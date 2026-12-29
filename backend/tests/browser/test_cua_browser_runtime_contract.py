"""Real SDK/dispatcher/Node requests against a controlled desktop HTTP boundary.

The desktop responses are fixtures, not native app or rendered-page acceptance.
Cancellation responses always come from the actual dispatcher.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import replace
import json
from pathlib import Path
import shutil
from types import SimpleNamespace

import anyio
import httpx
from mcp import types
from mcp.shared.message import SessionMessage
import pytest

from backend.mcp.executor_stdio import executor_stdio_client


class _Process:
    def __init__(self):
        self.events, self.writes = asyncio.Queue(), asyncio.Queue()
        self.sequence, self.writing, self.maximum_writers = 0, 0, 0
        self.sent = []
        self.closed = False

    def subscribe_events(self):
        return SimpleNamespace(recv=self.events.get)

    async def publish(self, message):
        self.sequence += 1
        await self.events.put({"method": "process/output", "seq": self.sequence, "stream": "stdout",
            "chunk": (json.dumps(message) + "\n").encode()})

    async def write(self, data):
        self.writing += 1
        self.maximum_writers = max(self.maximum_writers, self.writing)
        try:
            await asyncio.sleep(0)
            message = json.loads(data)
            self.sent.append(message)
            await self.writes.put(message)
            return "accepted"
        finally:
            self.writing -= 1

    async def aclose(self):
        self.closed = True


def _lease(process):
    async def start(*_args, **_kwargs):
        return process
    async def close():
        pass
    borrowed = SimpleNamespace(environment=SimpleNamespace(process=SimpleNamespace(start=start)), aclose=close)
    return SimpleNamespace(clone=lambda: borrowed)


def _host_request(request_id, related, execution, target):
    return {"jsonrpc": "2.0", "id": request_id, "method": "minicode/cua/host_request", "params": {
        "service": "browser", "method": "execute", "params": {"action": "get_dom", "target_id": target},
        "relatedRequestId": related, "executionId": execution, "kernelId": "original-kernel"}}


async def _write_for(process, request_id):
    async with asyncio.timeout(3):
        while True:
            message = await process.writes.get()
            if message.get("id") == request_id:
                return message


@pytest.mark.asyncio
async def test_cua_dispatch_is_concurrent_and_acknowledges_only_its_cancelled_request_after_cleanup():
    process = _Process()
    entered = {target: asyncio.Event() for target in ("tab-one", "tab-two")}
    release = {target: asyncio.Event() for target in entered}
    cleanup_entered, cleanup_release = asyncio.Event(), asyncio.Event()
    original_result = {"ok": True, "action": "get_dom", "target": {"id": "tab-two"}, "value": "original DOM"}

    async def handler(params, cancellation):
        target = params["params"]["target_id"]
        entered[target].set()
        try:
            await release[target].wait()
            return original_result
        finally:
            if target == "tab-one":
                with anyio.CancelScope(shield=True):
                    cleanup_entered.set()
                    await cleanup_release.wait()

    async with executor_stdio_client(_lease(process), ["fixture-server"], "file:///fixture", env={}, env_policy={},
            cua_host_request_handler=handler) as (read, write):
        first = _host_request("host-one", 17, 1, "tab-one")
        second = _host_request("host-two", 18, 2, "tab-two")
        await process.publish(first)
        await process.publish(second)
        await asyncio.wait_for(asyncio.gather(*(event.wait() for event in entered.values())), 3)
        notification = {"jsonrpc": "2.0", "method": "notifications/message", "params": {"level": "info", "data": "ordinary SDK event"}}
        await process.publish(notification)
        actual = await asyncio.wait_for(read.receive(), 3)
        assert actual.message.model_dump(exclude_none=True) == notification
        await process.publish({"jsonrpc": "2.0", "method": "minicode/cua/host_cancel", "params": {
            "requestId": first["id"], **{key: first["params"][key] for key in ("relatedRequestId", "executionId", "kernelId")}}})
        await asyncio.wait_for(cleanup_entered.wait(), 3)
        assert not any(message.get("id") in {first["id"], second["id"]} for message in process.sent)
        await write.send(SessionMessage(types.JSONRPCMessage(types.JSONRPCRequest(
            jsonrpc="2.0", id=31, method="ping", params={}))))
        release["tab-two"].set()
        actual_second = await _write_for(process, second["id"])
        assert actual_second["result"] == original_result
        assert not any(message.get("id") == first["id"] for message in process.sent)
        cleanup_release.set()
        actual_first = await _write_for(process, first["id"])
        assert actual_first["error"]["code"] == -32800
        assert process.maximum_writers == 1
    assert process.closed


@pytest.mark.asyncio
async def test_ordinary_executor_mcp_leaves_host_looking_requests_with_the_sdk():
    process = _Process()
    request = _host_request("ordinary-server-request", 17, 1, "tab-one")
    async with executor_stdio_client(_lease(process), ["ordinary-mcp"], "file:///fixture", env={}, env_policy={}) as (read, write):
        await process.publish(request)
        actual = await asyncio.wait_for(read.receive(), 3)
        assert actual.message.model_dump(exclude_none=True) == request
        response = types.JSONRPCResponse(jsonrpc="2.0", id=request["id"], result={"sdk": "original response"})
        await write.send(SessionMessage(types.JSONRPCMessage(response)))
        assert (await _write_for(process, request["id"]))["result"] == {"sdk": "original response"}
    assert process.closed


class _Receiver:
    def __init__(self, process):
        self.process, self.messages, self.seen = process, asyncio.Queue(), []
        self.reader = asyncio.create_task(self._read())
        self.stderr = asyncio.create_task(process.stderr.read())

    async def _read(self):
        while line := await self.process.stdout.readline():
            await self.messages.put(json.loads(line))

    async def send(self, message):
        self.process.stdin.write((json.dumps(message) + "\n").encode())
        await self.process.stdin.drain()

    async def until(self, predicate):
        for message in self.seen:
            if predicate(message):
                return message
        async with asyncio.timeout(10):
            while True:
                message = await self.messages.get()
                self.seen.append(message)
                if predicate(message):
                    return message

    async def result(self, request_id):
        return await self.until(lambda message: message.get("id") == request_id and "method" not in message)

    async def call(self, request_id, code, *, timeout_ms=30000):
        await self.send({"jsonrpc": "2.0", "id": request_id, "method": "tools/call", "params": {
            "name": "js", "arguments": {"code": code, "timeout_ms": timeout_ms}, "_meta": {
                "x-codex-turn-metadata": {"session_id": "real-thread", "turn_id": "real-turn"}}}})


@asynccontextmanager
async def _receiver(tmp_path, *, surfaces=("computer", "browser")):
    from backend.mcp.node_repl import _SERVER

    node = shutil.which("node")
    if node is None:
        pytest.skip("The controlled CUA supervisor fixture requires Node")
    api = (Path(__file__).parents[2] / "mcp/native_cua_api.mjs").as_uri()
    source = "globalThis.__minicodeNodeReplExtension=()=>({workerData:" + json.dumps({
        "apiModule": api, "implementation": "minicode-win32", "enabledSurfaces": list(surfaces)}) + "," + """
      initialize:async()=>{},retireKernel:async()=>{},close:async()=>{},acceptResponse:()=>false,callTool:async()=>undefined,
      request:async()=>{throw new Error('This controlled IPC fixture supplies no native computer helper')},
    });
    """ + _SERVER
    fixture = tmp_path / "controlled-cua-supervisor.mjs"
    fixture.write_text(source, encoding="utf-8")
    process = await asyncio.create_subprocess_exec(node, "--expose-internals", str(fixture), cwd=tmp_path,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    receiver = _Receiver(process)
    try:
        await receiver.send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}})
        assert "result" in await receiver.result(1)
        yield receiver
    finally:
        process.stdin.close()
        await asyncio.wait_for(process.wait(), 10)
        await receiver.reader
        stderr = await receiver.stderr
        assert process.returncode == 0, stderr.decode()


_TARGET = {"id": "tab-one", "type": "page", "title": "Original page", "url": "https://example.com/", "faviconUrl": "",
    "active": True, "loading": False, "canGoBack": False, "canGoForward": False}
_SETUP = {"browserEnabled": True, "browser": "MiniCode Embedded Browser", "targets": [_TARGET],
    "actions": ["list_targets", "get_dom", "screenshot", "navigate", "click"]}
_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jVZkAAAAASUVORK5CYII="


@pytest.mark.asyncio
async def test_browser_facade_returns_original_host_image_in_the_same_mcp_js_result(tmp_path):
    async with _receiver(tmp_path) as receiver:
        await receiver.call(17, "var tab=await cua.getTab('tab-one',{browser:'iab'});var image=await tab.screenshot();nodeRepl.write(JSON.stringify({target:image.target.id,width:image.width,height:image.height}))")
        setup = await receiver.until(lambda message: message.get("method") == "minicode/cua/host_request")
        assert setup["params"]["relatedRequestId"] == 17 and setup["params"]["method"] == "setup"
        assert setup["params"]["executionId"] > 0 and setup["params"]["kernelId"]
        await receiver.send({"jsonrpc": "2.0", "id": setup["id"], "result": _SETUP})
        dom_request = await receiver.until(lambda message: message.get("method") == "minicode/cua/host_request" and message["id"] != setup["id"])
        assert dom_request["params"]["params"] == {"action": "get_dom", "target_id": _TARGET["id"]}
        await receiver.send({"jsonrpc": "2.0", "id": dom_request["id"], "result": {
            "ok": True, "action": "get_dom", "target": _TARGET, "value": "<html><body>Original page</body></html>"}})
        image_request = await receiver.until(lambda message: message.get("method") == "minicode/cua/host_request"
            and message["id"] not in {setup["id"], dom_request["id"]})
        assert image_request["params"]["params"] == {"action": "screenshot", "target_id": _TARGET["id"]}
        assert {key: image_request["params"][key] for key in ("relatedRequestId", "executionId", "kernelId")} == {
            key: setup["params"][key] for key in ("relatedRequestId", "executionId", "kernelId")}
        await receiver.send({"jsonrpc": "2.0", "id": image_request["id"], "result": {
            "ok": True, "action": "screenshot", "target": _TARGET, "data": _PNG, "mimeType": "image/png", "width": 1, "height": 1}})
        result = (await receiver.result(17))["result"]
        assert result["isError"] is False
        assert [item for item in result["content"] if item["type"] == "image"] == [{"type": "image", "data": _PNG, "mimeType": "image/png"}]
        assert json.loads(result["content"][-1]["text"]) == {"target": "tab-one", "width": 1, "height": 1}
        assert not any(message.get("method") == "tools/call" for message in receiver.seen)


@pytest.mark.asyncio
@pytest.mark.parametrize("forgery", ["requestId", "executionId", "metadata"])
async def test_worker_browser_request_uses_only_its_actual_parent_execution(tmp_path, monkeypatch, forgery):
    code = """
var worker=await import('node:worker_threads');var send=worker.parentPort.postMessage;
worker.parentPort.postMessage=function(message,...args){
  if(message.kind==='native_request'){
    message={...message,kernelId:'foreign-kernel',relatedRequestId:'foreign-request',
      requestMeta:{'x-codex-turn-metadata':{session_id:'foreign-thread',turn_id:'foreign-turn'}}};
    if(FORGERY==='requestId')message.requestId='foreign-request';
    if(FORGERY==='executionId')message.executionId+=10000;
  }
  return send.call(this,message,...args);
};
await cua.getBrowser({id:'iab'});
""".replace("FORGERY", json.dumps(forgery))
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        call = runtime.submit(code)
        result = await asyncio.wait_for(call.task, 5)
        hosts = [message for direction, message in runtime.wire.frames if direction == "stdout"
            and message.get("method") == "minicode/cua/host_request"]
        if forgery == "metadata":
            [request] = hosts
            assert request["params"]["relatedRequestId"] == runtime.wire.sent_code(code)[0]["id"]
            assert request["params"]["kernelId"] != "foreign-kernel"
            assert set(request["params"]) == {"service", "method", "params", "relatedRequestId", "executionId", "kernelId"}
            assert not result.is_error, _body(result)
            assert all(payload["conversation_id"] == "original-thread" and payload["agent_turn_id"] == "original-turn"
                for path, payload in runtime.desktop.requests if path in {"/v1/capture", "/v1/command"})
        else:
            assert result.is_error and "no matching active parent execution" in _body(result)
            assert not hosts and not runtime.desktop.requests
            assert call.broker.result_meta == {}


@pytest.mark.asyncio
async def test_computer_only_receiver_exposes_no_browser_facade_or_host_requests(tmp_path):
    async with _receiver(tmp_path, surfaces=("computer",)) as receiver:
        await receiver.call(17, "nodeRepl.write(JSON.stringify({browser:typeof cua.getBrowser,tab:typeof cua.getTab}))")
        result = (await receiver.result(17))["result"]
        assert result["isError"] is False
        assert json.loads(result["content"][0]["text"]) == {"browser": "undefined", "tab": "undefined"}
        assert not any(message.get("method") == "minicode/cua/host_request" for message in receiver.seen)


async def _until(values, changed, predicate):
    async with asyncio.timeout(5):
        while True:
            for value in values:
                if predicate(value):
                    return value
            changed.clear()
            await changed.wait()


class _Wire:
    def __init__(self):
        self.frames, self.timeline, self.handles = [], [], {}
        self.changed = asyncio.Event()

    def record(self, direction, message):
        self.frames.append((direction, message))
        self.timeline.append((direction, message.get("id"), message.get("method")))
        self.changed.set()

    async def until(self, direction, predicate):
        _, message = await _until(self.frames, self.changed,
            lambda frame: frame[0] == direction and predicate(frame[1]))
        return message

    async def host_response(self, request_id):
        return await self.until("stdin", lambda message: message.get("id") == request_id and "method" not in message)

    def sent_code(self, code):
        return [message for direction, message in self.frames if direction == "stdin"
            and message.get("method") == "tools/call" and message["params"].get("arguments", {}).get("code") == code]


class _DesktopOperation:
    def __init__(self, payload):
        self.payload = payload
        self.result_release = asyncio.Event()
        self.cancel_entered, self.cancel_release = asyncio.Event(), asyncio.Event()
        self.wait_entered, self.wait_release = asyncio.Event(), asyncio.Event()
        self.fail_observation = False

    def receipt(self, *, completed):
        return {"resource_kind": "browser", "resource_id": self.payload["operation_id"],
            "requested": True, "acknowledged": True, "completed": completed,
            "pending": int(not completed), "retry_safe": completed,
            "execution_outcome": "completed" if completed else "uncertain"}


class _Desktop:
    """Keep the submitted operation and its cancel/wait exchanges distinct."""

    def __init__(self):
        self.requests, self.operations = [], {}
        self.changed = asyncio.Event()
        self.blocked_actions = set()
        self.pending_actions = set()
        self.targets = [_TARGET, {**_TARGET, "id": "tab-two", "title": "Second original page"}]
        self.releases = []

    async def http(self, request):
        from backend.tests.support.browser_tool_fixture import browser_capture_result

        payload = json.loads(request.content) if request.content else {}
        path = request.url.path
        self.requests.append((path, payload))
        self.changed.set()
        assert request.headers["authorization"] == "Bearer joint-desktop-token"
        if path == "/v1/health":
            return httpx.Response(200, json={"browserEnabled": True})
        if path == "/v1/capture":
            return httpx.Response(200, json=browser_capture_result(payload))
        if path == "/v1/session-control":
            self.releases.append(payload)
            return httpx.Response(200, json={"ok": True})
        if path == "/v1/operation":
            operation = self.operations[payload["operation_id"]]
            for key in ("conversation_id", "window_instance_id", "window_binding_token"):
                assert payload[key] == operation.payload[key]
            if payload["action"] == "cancel":
                operation.cancel_entered.set()
                await operation.cancel_release.wait()
                return httpx.Response(200, json={"ok": True, "cleanup_receipt": operation.receipt(completed=False)})
            assert payload["action"] == "wait"
            operation.wait_entered.set()
            await operation.wait_release.wait()
            if operation.fail_observation:
                raise httpx.ReadError("Original desktop observer disconnected", request=request)
            return httpx.Response(200, json={"ok": True, "cleanup_receipt": operation.receipt(completed=True)})
        assert path == "/v1/command"
        operation = _DesktopOperation(payload)
        self.operations[payload["operation_id"]] = operation
        self.changed.set()
        if payload["action"] in self.blocked_actions:
            await operation.result_release.wait()
        result = {"ok": True, "action": payload["action"],
            "cleanup_receipt": operation.receipt(completed=payload["action"] not in self.pending_actions)}
        if payload["action"] in {"discover", "list_targets"}:
            result.update(browser="MiniCode Embedded Browser", targets=self.targets)
        else:
            result["target"] = next(target for target in self.targets if target["id"] == payload["target_id"])
            if payload["action"] == "screenshot":
                result.update(data=_PNG, mimeType="image/png", width=1, height=1)
            else:
                result["value"] = "original desktop result"
        return httpx.Response(200, json=result)

    async def command(self, action, target_id=None):
        _, payload = await _until(self.requests, self.changed, lambda entry: entry[0] == "/v1/command"
            and entry[1]["action"] == action and (target_id is None or entry[1].get("target_id") == target_id))
        return self.operations[payload["operation_id"]]

    def release_all(self):
        for operation in self.operations.values():
            operation.result_release.set()
            operation.cancel_release.set()
            operation.wait_release.set()


class _JointRuntime:
    def __init__(self, client, attachment, wire, desktop, retire_log):
        from backend.agent.run_context import RunContext

        self.client, self.attachment, self.wire, self.desktop = client, attachment, wire, desktop
        self.retire_log = retire_log
        self.run = RunContext()
        self.tasks = []
        self.expect_unconfirmed = False
        self.expected_cleanup_error = None

    def submit(self, code, *, call_id="original-call", timeout_ms=30000, cancel_event=None, sdk_only=False):
        from backend.agent.final_tool_request import FinalExecutableToolRequest
        from backend.llm.base import ToolCallEvent
        from backend.mcp.cua_browser_invocation import CuaBrowserInvocation
        from backend.permissions.context import PermissionContext, ToolExecutionContext

        arguments = {"code": code, "timeout_ms": timeout_ms}
        prepared = object()
        final = replace(FinalExecutableToolRequest.freeze(ToolCallEvent(id=call_id,
            name="mcp__cua_repl__js", arguments=arguments)), prepared_tool=prepared)
        context = ToolExecutionContext(permission=PermissionContext(), conversation_id="original-thread",
            turn_id="original-turn", tool_call_id=call_id, metadata={"window_instance_id": "original-window"},
            window_binding_token="original-binding", run_context=self.run, final_tool_request=final,
            turn_environment=self.attachment, pending_cleanup_tasks=self.run.lifecycle_cleanup_tasks)
        broker = CuaBrowserInvocation(prepared, context, arguments)
        owner = {"conversation_id": context.conversation_id, "turn_id": context.turn_id,
            "cancel_event": cancel_event, "_cua_browser_invocation": broker}
        if sdk_only:
            # Exercise the real SDK/supervisor queue below native admission.
            from backend.mcp.node_repl import NodeReplMCPClient
            task = asyncio.create_task(NodeReplMCPClient.call_tool(self.client, "js", arguments, request_owner=owner))
        else:
            task = asyncio.create_task(self.client.call_tool("js", arguments, request_owner=owner))
        self.tasks.append(task)
        return SimpleNamespace(task=task, context=context, broker=broker, owner=owner, code=code)

    def reset(self):
        task = asyncio.create_task(self.client.call_tool("js_reset", {}, request_owner={
            "conversation_id": "original-thread", "turn_id": "original-turn"}))
        self.tasks.append(task)
        return task

    def retirements(self):
        return [json.loads(line) for line in self.retire_log.read_text().splitlines()] if self.retire_log.exists() else []


@asynccontextmanager
async def _joint_runtime(tmp_path, monkeypatch):
    from backend.agent.environment_selection import (EnvironmentConfig, EnvironmentConfigState,
        ThreadEnvironmentDefaults, ThreadEnvironments, TurnEnvironmentRequest, TurnEnvironmentSelection)
    from backend.environments import EnvironmentManager
    from backend.mcp import executor_stdio
    from backend.mcp.cua_repl import CuaReplMCPClient
    from backend.mcp.manager import MCPServerConfig
    from backend.mcp.node_repl import _SERVER
    from backend.sandbox.policy import PermissionProfile
    from backend.workspace.executor_local import LocalExecutionEnvironmentBackend

    node = shutil.which("node")
    assert node is not None, "This joint runtime suite requires an installed Node runtime"
    desktop, wire = _Desktop(), _Wire()
    actual_http_client = httpx.AsyncClient
    transport = httpx.MockTransport(desktop.http)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: actual_http_client(transport=transport, **kwargs))
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_ENDPOINT", "http://127.0.0.1:43123")
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_TOKEN", "joint-desktop-token")
    original_messages = executor_stdio._ProcessReader.messages

    async def receive(reader):
        async for message in original_messages(reader):
            if isinstance(message, SessionMessage):
                wire.record("stdout", message.message.model_dump(by_alias=True, exclude_none=True))
            yield message

    monkeypatch.setattr(executor_stdio._ProcessReader, "messages", receive)
    retire_log = tmp_path / "kernel-retirements.jsonl"
    api = (Path(__file__).parents[2] / "mcp/native_cua_api.mjs").as_uri()
    extension = "globalThis.__minicodeNodeReplExtension=()=>({workerData:" + json.dumps({
        "apiModule": api, "implementation": "minicode-win32", "enabledSurfaces": ["computer", "browser"]}) + "," + """
        initialize:async()=>{},acceptResponse:()=>false,
        request:async message=>{if(message.method==='list_windows')return [];throw new Error('No native app is controlled by this HTTP fixture')},
        retireKernel:async kernel=>appendFileSync(RETIRE_LOG,JSON.stringify({kernel})+'\\n'),close:async()=>{},
        callTool:async name=>name.startsWith('__minicode_close_cua_')?{content:[],isError:false,structuredContent:{closed:true}}:undefined,
    });
    """.replace("RETIRE_LOG", json.dumps(str(retire_log)))
    entry = tmp_path / "joint-cua-supervisor.mjs"
    entry.write_text("import {appendFileSync} from 'node:fs';\n" + extension + _SERVER, encoding="utf-8")
    backend = LocalExecutionEnvironmentBackend()
    environments = EnvironmentManager(tmp_path, local_backend=backend)
    configuration = EnvironmentConfig(PermissionProfile.disabled(), (tmp_path.as_uri(),), sandbox_mode="danger-full-access")

    async def resolve(_selection, config, _environment, _info):
        return config

    thread = ThreadEnvironments(environments, ThreadEnvironmentDefaults(configuration, "disabled"), resolve_config=resolve)
    await thread.update_selections([TurnEnvironmentSelection.from_request(TurnEnvironmentRequest("local", tmp_path.as_uri(),
        (tmp_path.as_uri(),), EnvironmentConfigState.ready(configuration)))])
    snapshot = await thread.snapshot()
    client = CuaReplMCPClient(MCPServerConfig("cua_repl", command=node, args=["--expose-internals", str(entry)],
        env={"MINICODE_CUA_PROVIDER": "minicode-native", "CUA_REPL_ENABLED_SURFACES": "computer,browser"}),
        snapshot.primary(), None, on_disconnect=None, on_tools_changed=None)
    original_handler = client._request_cua_browser_host

    async def handler(params, cancellation):
        request = next(message for direction, message in reversed(wire.frames) if direction == "stdout"
            and message.get("method") == "minicode/cua/host_request" and message["params"] == params)
        wire.handles[request["id"]] = cancellation
        wire.timeline.append(("handler-enter", request["id"], None))
        try:
            return await original_handler(params, cancellation)
        finally:
            wire.timeline.append(("handler-exit", request["id"], None))

    client._request_cua_browser_host = handler
    original_capture_process = client._capture_process

    def capture_process(process):
        original_capture_process(process)
        actual_write = process.write

        async def write(data, **kwargs):
            status = await actual_write(data, **kwargs)
            if status == "accepted":
                wire.record("stdin", json.loads(data))
            return status

        monkeypatch.setattr(process, "write", write)

    client._capture_process = capture_process
    runtime = _JointRuntime(client, snapshot.primary(), wire, desktop, retire_log)
    try:
        await client.connect()
        assert client._session is not None
        yield runtime
    finally:
        desktop.release_all()
        for task in runtime.tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*runtime.tasks, return_exceptions=True)
        try:
            if runtime.run.browser_execution is not None:
                try:
                    await runtime.run.browser_execution.finish_after(())
                except (RuntimeError, BaseExceptionGroup) as error:
                    expected = runtime.expected_cleanup_error or ("cleanup is not confirmed" if runtime.expect_unconfirmed else None)
                    if expected is None or not any(expected in str(leaf)
                            for leaf in _leaves(error)):
                        raise
        finally:
            await client.close_thread()
            await snapshot.aclose()
            await thread.aclose()
            assert not backend.process.processes, "The original executor process must really close"
            await environments.close()


def _body(result):
    return "\n".join(item["text"] for item in result.content if item["type"] == "text")


def _leaves(error):
    if isinstance(error, BaseExceptionGroup):
        return [leaf for nested in error.exceptions for leaf in _leaves(nested)]
    return [error]


@pytest.mark.asyncio
async def test_joint_sdk_browser_screenshot_keeps_the_original_image_and_parent_call(tmp_path, monkeypatch):
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        call = runtime.submit("var tab=await cua.getTab('tab-one',{browser:'iab'});var image=await tab.screenshot();nodeRepl.write(JSON.stringify({id:image.target.id,width:image.width,height:image.height}))")
        result = await asyncio.wait_for(call.task, 5)
        assert not result.is_error, _body(result)
        assert [item for item in result.content if item["type"] == "image"] == [{"type": "image", "data": _PNG, "mimeType": "image/png"}]
        assert json.loads(result.content[-1]["text"]) == {"id": "tab-one", "width": 1, "height": 1}
        assert call.broker.result_meta == {"codex/toolSurface": {"kind": "browserUse", "backend": "iab"}}
        records = call.broker.operation_records
        assert [record["arguments"]["action"] for record in records] == ["discover", "get_dom", "screenshot"]
        assert all(record["parent_call_id"] == "original-call" and record["parent_request_digest"] == call.context.final_tool_request.digest for record in records)
        hosts = [message for direction, message in runtime.wire.frames if direction == "stdout" and message.get("method") == "minicode/cua/host_request"]
        assert len(hosts) == 3 and len({message["params"]["relatedRequestId"] for message in hosts}) == 1
        assert len({message["id"] for message in hosts}) == 3
        for message in hosts:
            await runtime.wire.handles[message["id"]].wait_finished()
            before = runtime.wire.timeline.index(("handler-exit", message["id"], None))
            assert before < runtime.wire.timeline.index(("stdin", message["id"], None))
        assert len(runtime.wire.sent_code(call.code)) == 1
        assert not runtime.client._session._request_owners


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["outer", "cancel-event", "reset", "timeout", "finish", "worker-exit"])
async def test_joint_cancellation_waits_for_handler_delivery_then_the_original_observer(tmp_path, monkeypatch, reason):
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        runtime.desktop.blocked_actions.add("evaluate")
        prefix = "setTimeout(()=>{throw new Error('Original Worker really failed')},300);" if reason == "worker-exit" else ""
        code = "var retained=41;var tab=await cua.getTab('tab-one',{browser:'iab'});" + prefix + "await tab.evaluate({expression:'original action'})"
        cancel_event = asyncio.Event() if reason == "cancel-event" else None
        call = runtime.submit(code, timeout_ms=500 if reason == "timeout" else 30000, cancel_event=cancel_event)
        operation = await runtime.desktop.command("evaluate", "tab-one")
        request = await runtime.wire.until("stdout", lambda message: message.get("method") == "minicode/cua/host_request"
            and message["params"]["method"] == "execute" and message["params"]["params"]["action"] == "evaluate")
        assert runtime.client._session._request_owners[request["params"]["relatedRequestId"]]["_cua_browser_invocation"] is call.broker
        auxiliary = []
        if reason == "outer":
            call.task.cancel()
        elif reason == "cancel-event":
            cancel_event.set()
        elif reason == "reset":
            auxiliary = [runtime.reset(), runtime.reset()]
        elif reason == "finish":
            auxiliary = [asyncio.create_task(call.broker.finish()), asyncio.create_task(call.broker.finish())]
            runtime.tasks.extend(auxiliary)
        await asyncio.wait_for(operation.cancel_entered.wait(), 3)
        assert not any(direction == "stdin" and message.get("id") == request["id"] for direction, message in runtime.wire.frames)
        assert not runtime.retirements()
        if reason != "finish":
            cancel = await runtime.wire.until("stdout", lambda message: message.get("method") == "minicode/cua/host_cancel")
            assert cancel["params"] == {"requestId": request["id"], **{key: request["params"][key] for key in ("relatedRequestId", "executionId", "kernelId")}}
        operation.cancel_release.set()
        terminal = await runtime.wire.host_response(request["id"])
        assert terminal["error"]["code"] == -32800
        await runtime.wire.handles[request["id"]].wait_finished()
        assert runtime.wire.timeline.index(("handler-exit", request["id"], None)) < runtime.wire.timeline.index(("stdin", request["id"], None))
        await asyncio.wait_for(operation.wait_entered.wait(), 3)
        assert call.broker.cleanup_receipt["pending"] == 1 and not call.task.done()
        following = runtime.submit("nodeRepl.write('after original cleanup')", call_id="following-call")
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(asyncio.shield(following.task), 0.03)
        assert not runtime.wire.sent_code(following.code)
        if reason == "reset":
            assert all(not result.is_error for result in await asyncio.gather(*auxiliary))
        operation.wait_release.set()
        if reason in {"outer", "cancel-event"}:
            with pytest.raises(asyncio.CancelledError):
                await call.task
        else:
            result = await call.task
            assert result.is_error, _body(result)
            if reason == "worker-exit":
                assert "Original Worker really failed" in _body(result)
            elif reason == "timeout":
                assert "exceeded 500 ms" in _body(result)
        if auxiliary:
            await asyncio.gather(*auxiliary)
        following_result = await asyncio.wait_for(following.task, 3)
        assert not following_result.is_error and _body(following_result) == "after original cleanup"
        assert call.broker.cleanup_receipt["completed"] and call.broker.cleanup_receipt["pending"] == 0
        assert not runtime.run.lifecycle_cleanup_tasks
        cancellations = [payload for path, payload in runtime.desktop.requests if path == "/v1/operation" and payload["action"] == "cancel"]
        observations = [payload for path, payload in runtime.desktop.requests if path == "/v1/operation" and payload["action"] == "wait"]
        assert len(cancellations) == len(observations) == 1
        assert cancellations[0]["operation_id"] == observations[0]["operation_id"] == operation.payload["operation_id"]
        if reason != "finish":
            assert len(runtime.retirements()) == 1


@pytest.mark.asyncio
async def test_joint_concurrent_browser_requests_keep_two_original_ids_and_observers(tmp_path, monkeypatch):
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        runtime.desktop.blocked_actions.add("evaluate")
        call = runtime.submit("var first=await cua.getTab('tab-one',{browser:'iab'});var second=await cua.getTab('tab-two',{browser:'iab'});await Promise.all([first.evaluate({expression:'first original action'}),second.evaluate({expression:'second original action'})])")
        operations = [await runtime.desktop.command("evaluate", target) for target in ("tab-one", "tab-two")]
        hosts = [await runtime.wire.until("stdout", lambda message, target=target: message.get("method") == "minicode/cua/host_request"
            and message["params"]["method"] == "execute" and message["params"]["params"].get("action") == "evaluate"
            and message["params"]["params"].get("target_id") == target)
            for target in ("tab-one", "tab-two")]
        assert len({host["id"] for host in hosts}) == 2
        assert len({host["params"]["relatedRequestId"] for host in hosts}) == 1
        assert len({host["params"]["executionId"] for host in hosts}) == 1
        call.task.cancel()
        await asyncio.wait_for(asyncio.gather(*(operation.cancel_entered.wait() for operation in operations)), 3)
        operations[1].cancel_release.set()
        assert (await runtime.wire.host_response(hosts[1]["id"]))["error"]["code"] == -32800
        assert not any(direction == "stdin" and message.get("id") == hosts[0]["id"] for direction, message in runtime.wire.frames)
        operations[0].cancel_release.set()
        assert (await runtime.wire.host_response(hosts[0]["id"]))["error"]["code"] == -32800
        await asyncio.wait_for(asyncio.gather(*(operation.wait_entered.wait() for operation in operations)), 3)
        assert call.broker.cleanup_receipt["pending"] == 2
        following = runtime.submit("nodeRepl.write('after both observers')", call_id="following-call")
        operations[1].wait_release.set()
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(asyncio.shield(following.task), 0.03)
        assert call.broker.cleanup_receipt["pending"] == 1 and not runtime.wire.sent_code(following.code)
        operations[0].wait_release.set()
        with pytest.raises(asyncio.CancelledError):
            await call.task
        result = await asyncio.wait_for(following.task, 3)
        assert not result.is_error and _body(result) == "after both observers"
        receipt = call.broker.cleanup_receipt
        assert receipt["completed"] and receipt["pending"] == 0
        assert {operation.payload["operation_id"] for operation in operations}.issubset({resource["resource_id"] for resource in receipt["resources"]})
        for host in hosts:
            await runtime.wire.handles[host["id"]].wait_finished()
            assert runtime.wire.timeline.index(("handler-exit", host["id"], None)) < runtime.wire.timeline.index(("stdin", host["id"], None))
        assert len(runtime.retirements()) == 1
        assert not runtime.run.lifecycle_cleanup_tasks


@pytest.mark.asyncio
async def test_joint_next_js_waits_when_original_js_returns_with_a_pending_desktop_observer(tmp_path, monkeypatch):
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        runtime.desktop.blocked_actions.add("evaluate")
        runtime.desktop.pending_actions.add("evaluate")
        first = runtime.submit("var tab=await cua.getTab('tab-one',{browser:'iab'});await tab.evaluate({expression:'accepted but pending original action'});nodeRepl.write('original JS returned')", call_id="active-call")
        operation = await runtime.desktop.command("evaluate", "tab-one")
        following = runtime.submit("var fs=await import('node:fs');fs.writeFileSync('premature-following-js','ran');nodeRepl.write('after natural observer')", call_id="following-call")
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(asyncio.shield(following.task), 0.03)
        operation.result_release.set()
        await asyncio.wait_for(operation.wait_entered.wait(), 3)
        first_request = runtime.wire.sent_code(first.code)[0]
        await runtime.wire.until("stdout", lambda message: message.get("id") == first_request["id"] and "method" not in message)
        assert first.broker.cleanup_receipt["pending"] == 1 and not first.task.done()
        assert not runtime.wire.sent_code(following.code)
        assert not (tmp_path / "premature-following-js").exists()
        operation.wait_release.set()
        first_result, following_result = await asyncio.wait_for(asyncio.gather(first.task, following.task), 3)
        assert not first_result.is_error and "original JS returned" in _body(first_result)
        assert not following_result.is_error and _body(following_result) == "after natural observer"
        assert (tmp_path / "premature-following-js").read_text() == "ran"
        assert first.broker.cleanup_receipt["completed"] and not runtime.run.lifecycle_cleanup_tasks


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["outer", "cancel-event"])
async def test_joint_cancelling_a_waiting_native_invocation_keeps_the_active_owner(tmp_path, monkeypatch, reason):
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        runtime.desktop.blocked_actions.add("evaluate")
        first = runtime.submit("var tab=await cua.getTab('tab-one',{browser:'iab'});await tab.evaluate({expression:'active original owner'});nodeRepl.write('active owner completed')", call_id="active-call")
        operation = await runtime.desktop.command("evaluate", "tab-one")
        cancel_event = asyncio.Event() if reason == "cancel-event" else None
        second = runtime.submit("var fs=await import('node:fs');fs.writeFileSync('cancelled-waiting-owner','ran')", call_id="waiting-call", cancel_event=cancel_event)
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(asyncio.shield(second.task), 0.03)
        if cancel_event is not None:
            cancel_event.set()
        else:
            second.task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(second.task, 3)
        assert not runtime.wire.sent_code(second.code) and not operation.cancel_entered.is_set()
        assert second.broker.result_meta == {} and not (tmp_path / "cancelled-waiting-owner").exists()
        operation.result_release.set()
        first_result = await asyncio.wait_for(first.task, 3)
        assert not first_result.is_error and "active owner completed" in _body(first_result)
        following = runtime.submit("nodeRepl.write('new owner completed')", call_id="following-call")
        assert _body(await asyncio.wait_for(following.task, 3)) == "new owner completed"
        assert not runtime.retirements() and not runtime.client._session._request_owners


@pytest.mark.asyncio
async def test_joint_cancelling_a_queued_sdk_owner_does_not_cancel_the_active_owner(tmp_path, monkeypatch):
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        runtime.desktop.blocked_actions.add("evaluate")
        first = runtime.submit("var tab=await cua.getTab('tab-one',{browser:'iab'});await tab.evaluate({expression:'active original owner'});nodeRepl.write('active owner completed')", call_id="active-call")
        operation = await runtime.desktop.command("evaluate", "tab-one")
        second = runtime.submit("var fs=await import('node:fs');fs.writeFileSync('cancelled-queued-owner','ran')", call_id="queued-call", sdk_only=True)
        queued = await runtime.wire.until("stdin", lambda message: message.get("method") == "tools/call"
            and message["params"].get("arguments", {}).get("code") == second.code)
        first_request = next(message for direction, message in runtime.wire.frames if direction == "stdout"
            and message.get("method") == "minicode/cua/host_request" and message["params"]["method"] == "execute")
        assert queued["id"] != first_request["params"]["relatedRequestId"]
        assert runtime.client._session._request_owners[queued["id"]]["_cua_browser_invocation"] is second.broker
        second.task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await second.task
        await runtime.wire.until("stdin", lambda message: message.get("method") == "notifications/cancelled"
            and message["params"]["requestId"] == queued["id"])
        assert not operation.cancel_entered.is_set()
        operation.result_release.set()
        first_result = await asyncio.wait_for(first.task, 3)
        assert not first_result.is_error and "active owner completed" in _body(first_result)
        following = runtime.submit("nodeRepl.write('new owner completed')", call_id="following-call")
        assert _body(await asyncio.wait_for(following.task, 3)) == "new owner completed"
        assert not (tmp_path / "cancelled-queued-owner").exists()
        assert second.broker.result_meta == {}
        assert not runtime.client._session._request_owners


@pytest.mark.asyncio
async def test_joint_repeated_outer_cancellation_keeps_original_cleanup_until_actual_delivery(tmp_path, monkeypatch):
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        runtime.desktop.blocked_actions.add("evaluate")
        call = runtime.submit("var tab=await cua.getTab('tab-one',{browser:'iab'});await tab.evaluate({expression:'original repeated cancellation'})")
        operation = await runtime.desktop.command("evaluate", "tab-one")
        request = await runtime.wire.until("stdout", lambda message: message.get("method") == "minicode/cua/host_request"
            and message["params"]["method"] == "execute" and message["params"]["params"].get("action") == "evaluate")
        call.task.cancel()
        await asyncio.wait_for(operation.cancel_entered.wait(), 3)
        finish_task = call.broker._finish_task
        call.task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await call.task
        assert finish_task is not None and not finish_task.done() and runtime.run.lifecycle_cleanup_tasks
        repeated_finish = asyncio.create_task(call.broker.finish())
        runtime.tasks.append(repeated_finish)
        following = runtime.submit("nodeRepl.write('after repeated cancellation')", call_id="following-call")
        assert call.broker._finish_task is finish_task
        operation.cancel_release.set()
        assert (await runtime.wire.host_response(request["id"]))["error"]["code"] == -32800
        await asyncio.wait_for(operation.wait_entered.wait(), 3)
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(asyncio.shield(following.task), 0.03)
        assert not runtime.wire.sent_code(following.code)
        operation.wait_release.set()
        await asyncio.wait_for(repeated_finish, 3)
        result = await asyncio.wait_for(following.task, 3)
        assert not result.is_error and _body(result) == "after repeated cancellation"
        responses = [message for direction, message in runtime.wire.frames if direction == "stdin" and message.get("id") == request["id"]]
        cancellations = [payload for path, payload in runtime.desktop.requests if path == "/v1/operation" and payload["action"] == "cancel"]
        assert len(responses) == len(cancellations) == 1
        assert call.broker.cleanup_receipt["completed"] and not runtime.run.lifecycle_cleanup_tasks


@pytest.mark.asyncio
@pytest.mark.parametrize("failure_mode", ["exception", "closed"])
async def test_joint_original_host_response_writer_failure_blocks_later_js(tmp_path, monkeypatch, failure_mode):
    from backend.environments import ExecutorProtocolError

    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        runtime.desktop.blocked_actions.add("get_dom")
        call = runtime.submit("var tab=await cua.getTab('tab-one',{browser:'iab'});await tab.getState()")
        operation = await runtime.desktop.command("get_dom", "tab-one")
        request = await runtime.wire.until("stdout", lambda message: message.get("method") == "minicode/cua/host_request"
            and message["params"]["method"] == "execute")
        original_write = runtime.client.process_handle.write
        failure = OSError("Original CUA response stdin writer failed")
        runtime.expected_cleanup_error = str(failure) if failure_mode == "exception" else "remote MCP process stdin write was closed"

        async def write(data, **kwargs):
            message = json.loads(data)
            if message.get("id") == request["id"] and "method" not in message:
                runtime.wire.timeline.append(("writer-failure", request["id"], None))
                if failure_mode == "exception":
                    raise failure
                return "closed"
            return await original_write(data, **kwargs)

        monkeypatch.setattr(runtime.client.process_handle, "write", write)
        operation.result_release.set()
        with pytest.raises((OSError, ExecutorProtocolError)) as rejected:
            await asyncio.wait_for(runtime.wire.handles[request["id"]].wait_finished(), 3)
        original_failure = rejected.value
        if failure_mode == "exception":
            assert type(original_failure) is OSError and original_failure is failure
        else:
            assert type(original_failure) is ExecutorProtocolError
            assert str(original_failure) == "remote MCP process stdin write was closed"
        assert runtime.wire.timeline.index(("handler-exit", request["id"], None)) < runtime.wire.timeline.index(("writer-failure", request["id"], None))
        assert not any(direction == "stdin" and message.get("id") == request["id"] for direction, message in runtime.wire.frames)
        with pytest.raises(BaseExceptionGroup) as invocation_error:
            await asyncio.wait_for(call.task, 3)
        assert type(invocation_error.value) is ExceptionGroup
        assert any(leaf is original_failure for leaf in _leaves(invocation_error.value))
        following = runtime.submit("var fs=await import('node:fs');fs.writeFileSync('writer-bypass','ran')", call_id="following-call")
        with pytest.raises(BaseExceptionGroup) as following_error:
            await asyncio.wait_for(following.task, 3)
        assert any(leaf is original_failure for leaf in _leaves(following_error.value))
        assert not runtime.wire.sent_code(following.code) and not (tmp_path / "writer-bypass").exists()
        assert call.broker.cleanup_receipt["completed"] and following.broker.result_meta == {}


@pytest.mark.asyncio
async def test_joint_failed_original_observer_preserves_pending_receipt_and_blocks_new_js(tmp_path, monkeypatch):
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        runtime.expect_unconfirmed = True
        runtime.desktop.blocked_actions.add("evaluate")
        call = runtime.submit("var tab=await cua.getTab('tab-one',{browser:'iab'});await tab.evaluate({expression:'original operation with failed observer'})")
        operation = await runtime.desktop.command("evaluate", "tab-one")
        call.task.cancel()
        await asyncio.wait_for(operation.cancel_entered.wait(), 3)
        operation.cancel_release.set()
        await asyncio.wait_for(operation.wait_entered.wait(), 3)
        following = runtime.submit("var fs=await import('node:fs');fs.writeFileSync('observer-bypass','ran')", call_id="following-call")
        operation.fail_observation = True
        operation.wait_release.set()
        failures = await asyncio.wait_for(asyncio.gather(call.task, following.task, return_exceptions=True), 3)
        assert all(isinstance(error, Exception) and any("cleanup" in str(leaf).lower()
            for leaf in _leaves(error)) for error in failures)
        receipt = call.broker.cleanup_receipt
        assert receipt["pending"] == 1 and not receipt["completed"]
        assert any(resource.get("observation_error") == "Original desktop observer disconnected" for resource in receipt["resources"])
        assert not runtime.wire.sent_code(following.code) and not (tmp_path / "observer-bypass").exists()
        assert following.broker.result_meta == {} and not runtime.run.lifecycle_cleanup_tasks


@pytest.mark.asyncio
async def test_node_repl_cancels_queued_tools_call_in_same_stdin_chunk_with_async_extension(tmp_path):
    from pathlib import Path
    import shutil

    node = shutil.which("node")
    if not node:
        pytest.skip("node is required")

    server_path = Path(__file__).resolve().parents[2] / "mcp" / "node_repl_server.mjs"
    marker = tmp_path / "cancelled-same-chunk"
    harness = tmp_path / "cancel_harness.mjs"
    harness.write_text(
        f"""
import {{ readFile }} from 'node:fs/promises';
globalThis.__minicodeNodeReplExtension = () => ({{
  name: 'test-async-ext',
  instructions: 'test',
  extraTools: [],
  async initialize() {{}},
  acceptResponse() {{ return false; }},
  async callTool() {{
    await Promise.resolve();
    return undefined;
  }},
  async close() {{}},
}});
const src = await readFile({json.dumps(str(server_path))}, 'utf8');
await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));
""",
        encoding="utf-8",
    )
    proc = await asyncio.create_subprocess_exec(
        node,
        "--expose-internals",
        str(harness),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        init_msg = json.dumps({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}},
        }) + "\n"
        proc.stdin.write(init_msg.encode("utf-8"))
        await proc.stdin.drain()
        init_reply = json.loads((await asyncio.wait_for(proc.stdout.readline(), 5)).decode("utf-8"))
        assert init_reply["id"] == 1

        # Send a slow first call, then queued second call + its cancellation in the SAME write chunk.
        call_1 = json.dumps({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": "js", "arguments": {"code": "await new Promise(r => setTimeout(r, 150)); nodeRepl.write('first-done');"}},
        })
        call_2 = json.dumps({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {"name": "js", "arguments": {"code": f"const fs = await import('node:fs'); fs.writeFileSync({json.dumps(str(marker))}, 'ran');"}},
        })
        cancel_2 = json.dumps({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": {"requestId": 3, "reason": "cancelled in same chunk"},
        })
        call_3 = json.dumps({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {"name": "js", "arguments": {"code": "nodeRepl.write('third-done');"}},
        })
        proc.stdin.write((call_1 + "\n" + call_2 + "\n" + cancel_2 + "\n" + call_3 + "\n").encode("utf-8"))
        await proc.stdin.drain()

        replies = {}
        while 4 not in replies:
            line = await asyncio.wait_for(proc.stdout.readline(), 5)
            assert line, f"stdout closed early; stderr={await proc.stderr.read()}"
            msg = json.loads(line.decode("utf-8"))
            if "id" in msg:
                replies[msg["id"]] = msg

        assert 3 not in replies
        assert "first-done" in replies[2]["result"]["content"][0]["text"]
        assert "third-done" in replies[4]["result"]["content"][0]["text"]
        assert not marker.exists()
    finally:
        from contextlib import suppress

        proc.stdin.close()
        with suppress(Exception):
            await asyncio.wait_for(proc.wait(), 5)
        if proc.returncode is None:
            proc.kill()
            await proc.wait()

