"""Browser broker lifecycle through the actual host dispatcher and stdin writes."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import replace
import json
from types import SimpleNamespace

import anyio
import httpx
import pytest

from backend.environments import ExecutorProtocolError
from backend.mcp.cua_browser_invocation import CuaBrowserInvocation
from backend.mcp.executor_stdio import executor_stdio_client
from backend.tests.support.embedded_browser_fixture import COMMAND, OwnedBrowser, final_context


class BrowserProcess:
    def __init__(self):
        self.events, self.responses = asyncio.Queue(), asyncio.Queue()
        self.delivery_entered, self.delivery_release = asyncio.Event(), asyncio.Event()
        self.delivery_release.set()
        self.sent, self.handles, self.exits = [], [], []
        self.sequence, self.failed_id = 0, None

    def subscribe_events(self):
        return SimpleNamespace(recv=self.events.get)

    async def publish(self, host_id, arguments=COMMAND):
        self.sequence += 1
        message = {"jsonrpc": "2.0", "id": host_id, "method": "minicode/cua/host_request", "params": {
            "service": "browser", "method": "execute", "params": arguments,
            "relatedRequestId": 17, "executionId": 1, "kernelId": "original-kernel"}}
        await self.events.put({"method": "process/output", "seq": self.sequence, "stream": "stdout",
            "chunk": (json.dumps(message) + "\n").encode()})

    async def write(self, data):
        message = json.loads(data)
        self.delivery_entered.set()
        await self.delivery_release.wait()
        if message["id"] == self.failed_id:
            return "rejected"
        self.sent.append(message)
        await self.responses.put(message)
        return "accepted"

    async def aclose(self):
        pass


@asynccontextmanager
async def dispatcher(case):
    process = BrowserProcess()
    broker = CuaBrowserInvocation(case.prepared, case.context, case.context.final_tool_request.argument_values())

    async def start(*_args, **_kwargs):
        return process

    async def close():
        pass

    async def handle(params, cancellation):
        process.handles.append(cancellation)
        try:
            return await broker.request(params["method"], params["params"], cancellation=cancellation)
        finally:
            process.exits.append(params["params"].get("target_id"))

    borrowed = SimpleNamespace(environment=SimpleNamespace(process=SimpleNamespace(start=start)), aclose=close)
    lease = SimpleNamespace(clone=lambda: borrowed)
    async with executor_stdio_client(lease, ["owned-browser-fixture"], "file:///fixture", env={}, env_policy={},
            cua_host_request_handler=handle):
        yield broker, process


@pytest.mark.parametrize("change", ["prepared", "call", "arguments"])
@pytest.mark.asyncio
async def test_broker_requires_the_original_frozen_mcp_invocation(monkeypatch, tmp_path, change):
    case = OwnedBrowser(monkeypatch, tmp_path)
    try:
        prepared, context = case.prepared, case.context
        arguments = context.final_tool_request.argument_values()
        if change == "prepared":
            prepared = object()
        elif change == "call":
            context = replace(context, tool_call_id="another-cua-call")
        else:
            arguments["code"] = "a different executable program"
        with pytest.raises(ValueError, match="originally authorized"):
            CuaBrowserInvocation(prepared, context, arguments)
        assert not case.calls
    finally:
        await case.close()


@pytest.mark.asyncio
async def test_unused_invocation_has_no_browser_surface_or_capture_side_effect(monkeypatch, tmp_path):
    case = OwnedBrowser(monkeypatch, tmp_path)
    try:
        broker = CuaBrowserInvocation(case.prepared, case.context, case.context.final_tool_request.argument_values())
        await broker.wait_for_prior_cleanup()
        await broker.finish()
        await broker.finish()
        assert broker.result_meta == broker.cleanup_receipt == {}
        assert broker.operation_records == [] and not case.calls
        assert case.context.run_context.browser_execution is None
    finally:
        await case.close()


@pytest.mark.asyncio
async def test_returned_host_request_remains_owned_until_actual_terminal_stdin_acceptance(monkeypatch, tmp_path):
    case = OwnedBrowser(monkeypatch, tmp_path)
    finish = None
    try:
        async with dispatcher(case) as (broker, process):
            process.delivery_release.clear()
            await process.publish("original-host-one")
            await asyncio.wait_for(process.delivery_entered.wait(), 1)
            assert process.exits == ["original-page"] and not process.sent
            finish = asyncio.create_task(broker.finish())
            await asyncio.sleep(0)
            assert not finish.done()
            assert broker._finish_task in case.context.pending_cleanup_tasks
            assert broker._finish_task in case.context.run_context.browser_execution.pending
            process.delivery_release.set()
            response = await asyncio.wait_for(process.responses.get(), 1)
            assert response["id"] == "original-host-one" and response["result"]["value"] == "original browser result"
            await asyncio.wait_for(finish, 1)
            assert broker.result_meta == {"codex/toolSurface": {"kind": "browserUse", "backend": "iab"}}
            assert broker.cleanup_receipt == {}
            assert broker.operation_records[0]["parent_call_id"] == case.context.tool_call_id
            assert not case.context.pending_cleanup_tasks
    finally:
        if finish is not None:
            await asyncio.gather(finish, return_exceptions=True)
        await case.close()


@pytest.mark.asyncio
async def test_finish_uses_dispatcher_scope_and_retains_both_observers_after_repeated_caller_cancel(monkeypatch, tmp_path):
    case = OwnedBrowser(monkeypatch, tmp_path)
    case.hold_command = True
    case.cancel_release.clear()
    callers = []
    try:
        async with dispatcher(case) as (broker, process):
            await process.publish("original-host-one")
            await process.publish("original-host-two", {**COMMAND, "target_id": "second-page"})
            ids = [await asyncio.wait_for(case.command_entered.get(), 1) for _ in range(2)]
            assert len(set(ids)) == 2
            caller = asyncio.create_task(broker.finish())
            callers.append(caller)
            cancelled = [await asyncio.wait_for(case.cancel_entered.get(), 1) for _ in range(2)]
            assert set(cancelled) == set(ids) and not process.sent and not process.exits
            original_finish = broker._finish_task
            caller.cancel()
            with pytest.raises(asyncio.CancelledError):
                await caller
            assert not original_finish.done() and original_finish in case.context.pending_cleanup_tasks
            case.cancel_release.set()
            observed = [await asyncio.wait_for(case.wait_entered.get(), 1) for _ in range(2)]
            responses = [await asyncio.wait_for(process.responses.get(), 1) for _ in range(2)]
            assert set(observed) == set(ids)
            assert {response["id"] for response in responses} == {"original-host-one", "original-host-two"}
            assert all(response["error"]["code"] == -32800 for response in responses)
            assert not original_finish.done() and broker.cleanup_receipt["pending"] == 2
            second_caller = asyncio.create_task(broker.finish())
            callers.append(second_caller)
            await asyncio.sleep(0)
            second_caller.cancel()
            with pytest.raises(asyncio.CancelledError):
                await second_caller
            assert broker._finish_task is original_finish and not original_finish.done()
            case.operation_releases[ids[0]].set()
            await asyncio.wait_for(asyncio.gather(*tuple(broker._service.execution._cleanup_tasks[ids[0]])), 1)
            assert not original_finish.done() and broker.cleanup_receipt["pending"] == 1
            case.operation_releases[ids[1]].set()
            await asyncio.wait_for(broker.finish(), 1)
            assert broker.cleanup_receipt["completed"] and broker.cleanup_receipt["pending"] == 0
            assert not broker.cleanup_receipt["retry_safe"]
            cancellations = [payload for path, payload in case.calls if path == "/v1/operation" and payload["action"] == "cancel"]
            assert len(cancellations) == 2 and {payload["operation_id"] for payload in cancellations} == set(ids)
            assert not case.context.pending_cleanup_tasks
    finally:
        await case.close()
        await asyncio.gather(*callers, return_exceptions=True)


@pytest.mark.asyncio
async def test_failed_terminal_write_still_waits_for_real_browser_observation_before_reporting_error(monkeypatch, tmp_path):
    case = OwnedBrowser(monkeypatch, tmp_path)
    case.pending_commands = True
    finish = None
    try:
        with pytest.raises(ExceptionGroup) as transport_failure:
            async with dispatcher(case) as (broker, process):
                process.failed_id = "original-host-one"
                process.delivery_release.clear()
                await process.publish("original-host-one")
                operation_id = await asyncio.wait_for(case.wait_entered.get(), 1)
                await asyncio.wait_for(process.delivery_entered.wait(), 1)
                finish = asyncio.create_task(broker.finish())
                with anyio.CancelScope(shield=True):
                    process.delivery_release.set()
                    with pytest.raises(ExecutorProtocolError, match="stdin write was rejected"):
                        await asyncio.wait_for(process.handles[0].wait_finished(), 1)
                    assert not finish.done() and broker.cleanup_receipt["pending"] == 1
                    case.operation_releases[operation_id].set()
                    with pytest.raises(ExceptionGroup) as owner_failure:
                        await asyncio.wait_for(finish, 1)
                    assert any(isinstance(error, ExecutorProtocolError) for error in owner_failure.value.exceptions)
                    assert broker.cleanup_receipt["completed"] and broker.cleanup_receipt["pending"] == 0
                    assert not process.sent and not case.releases
        assert any(isinstance(error, ExecutorProtocolError) for error in transport_failure.value.exceptions)
    finally:
        await case.close()
        if finish is not None:
            await asyncio.gather(finish, return_exceptions=True)


@pytest.mark.asyncio
async def test_observer_failure_keeps_pending_and_blocks_new_owner_before_a_new_capture(monkeypatch, tmp_path):
    case = OwnedBrowser(monkeypatch, tmp_path)
    case.pending_commands = True
    case.observation_error = httpx.ConnectError("Original browser observer disconnected")
    try:
        async with dispatcher(case) as (broker, process):
            await process.publish("original-host-one")
            operation_id = await asyncio.wait_for(case.wait_entered.get(), 1)
            await asyncio.wait_for(process.responses.get(), 1)
            finish = asyncio.create_task(broker.finish())
            await asyncio.sleep(0)
            case.operation_releases[operation_id].set()
            with pytest.raises(ExceptionGroup) as failure:
                await asyncio.wait_for(finish, 1)
            assert "not confirmed" in repr(failure.value.exceptions)
            assert broker.cleanup_receipt["pending"] == 1 and not broker.cleanup_receipt["completed"]
            assert broker.cleanup_receipt["observation_error"] == str(case.observation_error)
            prepared, next_context = final_context(case.context, {"code": "next actual js"}, call_id="next-cua-call")
            next_broker = CuaBrowserInvocation(prepared, next_context, next_context.final_tool_request.argument_values())
            count = len(case.calls)
            with pytest.raises(ExceptionGroup):
                await next_broker.wait_for_prior_cleanup()
            assert len(case.calls) == count and next_broker.result_meta == {}
            assert not case.releases
    finally:
        await case.close()


@pytest.mark.parametrize("arguments", [
    {"action": "cdp", "target_id": "original-page", "method": "Runtime.evaluate"},
    {"action": "webmcp_list_tools", "target_id": "original-page"},
    {"action": "get_dom", "target_id": "original-page", "cdp_endpoint": "http://127.0.0.1:9222"},
])
@pytest.mark.asyncio
async def test_cua_rejects_raw_or_external_browser_actions_without_inventing_surface_use(monkeypatch, tmp_path, arguments):
    case = OwnedBrowser(monkeypatch, tmp_path)
    try:
        async with dispatcher(case) as (broker, process):
            await process.publish("original-host-one", arguments)
            response = await asyncio.wait_for(process.responses.get(), 1)
            assert response["error"]["code"] == -32000
            await asyncio.wait_for(broker.finish(), 1)
            assert not case.calls and not broker.operation_records
            assert broker.result_meta == broker.cleanup_receipt == {}
    finally:
        await case.close()


@pytest.mark.asyncio
async def test_handler_cancelled_error_from_approval_interrupt_writes_cancel_error_and_keeps_transport_alive(
    monkeypatch, tmp_path
):
    from backend.tests.support.embedded_browser_fixture import ORIGIN

    case = OwnedBrowser(monkeypatch, tmp_path)
    case.subjects = (ORIGIN,)

    async def cancel_returning_approve(_request_id):
        return {"action": "cancel"}

    case.context = replace(case.context, approval_handler=cancel_returning_approve)
    try:
        async with dispatcher(case) as (broker, process):
            # Case 1: handler itself raises asyncio.CancelledError (as browser_approval does on {"action": "cancel"})
            # without scope.cancel_called being triggered first.
            await process.publish("cancel-host-one")
            response = await asyncio.wait_for(process.responses.get(), 1)
            assert response["id"] == "cancel-host-one"
            assert response["error"]["code"] == -32800
            assert "cancelled" in response["error"]["message"].lower()

            # Followup host request over the exact same stdio transport must still work!
            case.subjects = ()
            await process.publish("followup-host-two")
            followup = await asyncio.wait_for(process.responses.get(), 1)
            assert followup["id"] == "followup-host-two"
            assert followup["result"]["value"] == "original browser result"

            # finish() must settle cleanly without turning the healthy cancellation into BaseExceptionGroup.
            await asyncio.wait_for(broker.finish(), 1)
            assert not case.context.pending_cleanup_tasks
    finally:
        await case.close()


@pytest.mark.asyncio
async def test_disconnected_pool_connection_and_cua_companion_are_retired_and_replaced(tmp_path):
    from unittest.mock import AsyncMock
    from backend.mcp.connections import MCPConnectionPool
    from backend.mcp.node_repl import NodeReplCompanions

    # 1. MCPConnectionPool retires and replaces a dead started connection whose client disconnected.
    pool = MCPConnectionPool()
    created_clients = []

    def make_capture():
        def capture():
            client = SimpleNamespace(
                connected=True,
                instructions="inst",
                tool_catalog_cacheable=False,
                _http_recovering=False,
                connect=AsyncMock(),
                list_tools=AsyncMock(return_value=[]),
                close=AsyncMock(return_value=True),
            )
            created_clients.append(client)

            async def factory(_conn):
                return client

            async def close(c):
                if c is not None:
                    await c.close()

            return factory, close

        return capture

    view1 = pool.acquire(
        name="demo",
        identity=("demo", 1),
        catalog_identity=("demo", 1),
        capture=make_capture(),
        on_disconnect=AsyncMock(),
        on_tools_changed=AsyncMock(),
    )
    first_conn = view1.connection
    await view1.wait_for_startup()
    assert len(created_clients) == 1
    assert not first_conn.disconnected

    # Simulate transport disconnect without closing the MCPConnection itself.
    created_clients[0].connected = False
    assert first_conn.disconnected

    await view1.aclose()
    view2 = pool.acquire(
        name="demo",
        identity=("demo", 1),
        catalog_identity=("demo", 1),
        capture=make_capture(),
        on_disconnect=AsyncMock(),
        on_tools_changed=AsyncMock(),
    )
    second_conn = view2.connection
    assert second_conn is not first_conn
    await view2.wait_for_startup()
    assert len(created_clients) == 2
    assert first_conn.retired
    created_clients[0].close.assert_awaited_once()
    await view2.aclose()
    await pool.aclose()

    # 2. Companion owner retires and replaces a disconnected companion (with 0 views and with active view).
    class _FakeCompanionClient:
        def __init__(self, _config, _attachment, _network, **_kwargs):
            self.connected = True
            self.instructions = ""
            self.tool_catalog_cacheable = False
            self.list_tools = AsyncMock(return_value=[])
            self.close_thread = AsyncMock()

    scope = SimpleNamespace(identity=lambda: {"scope": "companion"})
    attachment = SimpleNamespace(
        is_remote=False,
        environment=object(),
        permission_scope=scope,
        config=SimpleNamespace(
            mcp_policy=None,
            shell_environment_policy=SimpleNamespace(
                inherit="core",
                ignore_default_excludes=False,
                exclude=(),
                set_values={},
                include_only=(),
            ),
        ),
        selection=SimpleNamespace(cwd=tmp_path.as_uri(), environment_id="local"),
    )
    monkeypatch_node = shutil.which("node") if "shutil" in globals() else __import__("shutil").which("node")
    if monkeypatch_node is not None:
        companions = NodeReplCompanions()
        companions.client_type = _FakeCompanionClient
        cfg1 = await companions.admit(attachment, None)
        client1, comp_view1 = companions.client_for(
            cfg1, on_disconnect=AsyncMock(), on_tools_changed=AsyncMock()
        )
        # Mark underlying startup task done as if connect() finished, then drop client.connected.
        comp1 = companions.instances[companions.active_key]
        done_task = asyncio.get_running_loop().create_future()
        done_task.set_result(SimpleNamespace(client=client1, tools=[], instructions=""))
        comp1.connection.task = done_task
        client1.connected = False
        assert comp1.connection.disconnected

        cfg2 = await companions.admit(attachment, None)
        comp2 = companions.instances[companions.active_key]
        assert comp2 is not comp1
        assert comp1.retired and comp1 in companions._retired
        await comp_view1.aclose()
        client1.close_thread.assert_awaited_once()
        assert comp1.closed and comp1 not in companions._retired
        await companions.aclose()
