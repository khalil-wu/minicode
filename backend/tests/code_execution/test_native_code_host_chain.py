from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, contextmanager

import pytest

from backend.agent.code_execution import CodeExecutionRuntime
from backend.agent.code_execution_store import CodeExecutionStore
from backend.agent.context import ContextBuilder
from backend.agent.native_code_host import NativeCodeHostSession
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.turn_kernel import TurnKernel
from backend.config import LLMSettings
from backend.llm.base import StreamEvent, StreamEventType, ToolCallEvent
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tests.ws import test_ws_code_cell_ownership as ownership
from backend.tests.code_execution.test_code_execution import ScriptModel, run_model
from backend.tests.code_execution.test_codex_code_mode_media_chain import PNG, wav_url
from backend.tests.code_execution.test_source_code_mode_chain import definition
from backend.tools.code_execution import ExecTool, WaitTool
from backend.tools.registry import ToolRegistry
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy


@asynccontextmanager
async def session(*, limits=None):
    host = NativeCodeHostSession(limits=limits)
    try:
        yield host
    finally:
        await host.aclose()


async def run(host, code, *, catalog=(), invoke=None, notify=None, yield_time_ms=10000):
    async def unavailable(request, sink):
        await sink({"error": "No tools in this probe"})
    cell = host.cell(invoke=invoke or unavailable, notify=notify or (lambda text: None))
    result = await cell.execute(code=code, catalog=list(catalog), tool_call_id="source-parent",
        yield_time_ms=yield_time_ms, max_output_tokens=10000)
    return cell, result


def text(result):
    response = next(iter(result.values()))
    return [item["text"] for item in response["content_items"] if item["type"] == "input_text"]


@pytest.mark.asyncio
@pytest.mark.parametrize("terminate", [False, True])
async def test_wait_on_consumed_native_cell_matches_host_missing_result(tmp_path, terminate):
    async def collect_again(report):
        assert report["status"] == "completed" and report["output"] == ["once"]
        return ToolCallEvent(id="repeat", name="wait", arguments={"cell_id": report["cell_id"], "terminate": terminate})

    model = ScriptModel("text('once');", after_first=collect_again, exec_name="exec", wait_name="wait")
    model._settings = LLMSettings(api_key="source")
    state, _, _, _, _ = await run_model(tmp_path, model, model_info=definition(), canonical_registry=True)
    assert state.terminal_status == "completed", model.reports
    first, repeat = model.reports
    assert repeat["status"] == "failed" and repeat["output"] == []
    assert repeat["error"] == f"exec cell {first['cell_id']} not found"
    message = next(m for m in model.inputs[-1] if m.role == "tool" and m.tool_call_id == "repeat")
    header, error = message.code_mode_output
    assert header["text"].startswith("Script failed\nWall time ")
    assert error == {"type": "input_text", "text": "Script error:\n" + repeat["error"]}
    # Independently ask the bundled host about an already collected cell.
    async with session() as host:
        cell, result = await run(host, "text('once');")
        assert text(result) == ["once"]
        missing = await cell.observe(0)
        assert missing["Result"]["error_text"] == f"exec cell {cell.id} not found"
        await cell.aclose()


def native_runtime(tmp_path, store, call_id):
    owner = RunContext()
    owner.code_store = store
    context = ToolExecutionContext(
        permission=PermissionContext(), run_context=owner, workspace_root=tmp_path,
        tool_registry=ToolRegistry(), tool_call_id=call_id,
        metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: ToolsetPolicy.default()})
    return CodeExecutionRuntime(context=ContextBuilder(workspace_root=tmp_path),
        state=AgentState(user_message="collect", workspace_root=tmp_path), tool_context=context,
        permission_checker=None, skill_manager=None, turn_kernel=None)


@pytest.mark.asyncio
async def test_native_concurrent_waiters_collect_once_across_turns_and_keep_other_sessions_isolated(tmp_path):
    store, other = CodeExecutionStore(), CodeExecutionStore()
    issuer = native_runtime(tmp_path, store, "issuer")
    reader = native_runtime(tmp_path, store, "reader")
    outsider = native_runtime(tmp_path, other, "outsider")
    try:
        result = await issuer.execute("text('first');await yield_control();"
            "await new Promise(resolve=>setTimeout(resolve,250));text('last');",
            issuer.tool_context, yield_time_ms=10000, tool_name="exec")
        cell_id = result.runtime_metadata["code_cell"]["cell_id"]
        assert result.runtime_metadata["code_cell"]["status"] == "running"
        assert result.code_mode_output == [{"type": "input_text", "text": "first"}]
        issuer.finish_turn()
        unrelated = await outsider.wait(cell_id, yield_time_ms=0, native_wait=True, terminate=True)
        assert unrelated.is_error and unrelated.runtime_metadata["code_cell"]["error"] == f"exec cell {cell_id} not found"
        observations = await asyncio.gather(*(reader.wait(cell_id, yield_time_ms=10000, native_wait=True) for _ in range(2)))
        success, missing = sorted(observations, key=lambda item: item.is_error)
        assert not success.is_error and success.code_mode_output == [{"type": "input_text", "text": "last"}]
        assert missing.is_error and missing.runtime_metadata["code_cell"]["error"] == f"exec cell {cell_id} not found"
        assert cell_id not in store.receipts and cell_id not in store.cells
        legacy = await reader.wait(cell_id, yield_time_ms=0)
        assert legacy.error_kind == "code_cell_unavailable" and legacy.code_mode_output is None
    finally:
        await asyncio.gather(store.aclose(), other.aclose())


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["terminate", "cleanup", "cancelled"])
@pytest.mark.parametrize("queued", [False, True], ids=["terminal-frame", "queued-yield"])
async def test_only_explicit_termination_collects_unobserved_native_media(tmp_path, monkeypatch, action, queued):
    store = CodeExecutionStore()
    issuer = native_runtime(tmp_path, store, "issuer")
    ready = asyncio.Event()
    notify = issuer._deliver_notifications

    def delivered(cell, notifications):
        notify(cell, notifications)
        if notifications == [{"text": "ready"}]:
            ready.set()

    monkeypatch.setattr(issuer, "_deliver_notifications", delivered)
    image_url = "data:image/png;base64," + PNG
    audio_url = wav_url(800)
    code = ("text('seen');await yield_control();text('pending');"
            f"image('{image_url}');audio('{audio_url}');"
            "text('end');notify('ready');await new Promise(()=>{});")
    try:
        initial = await issuer.execute(code, issuer.tool_context, yield_time_ms=10000, tool_name="exec")
        assert initial.code_mode_output == [{"type": "input_text", "text": "seen"}]
        cell_id = initial.runtime_metadata["code_cell"]["cell_id"]
        await asyncio.wait_for(ready.wait(), 5)
        if queued:
            cell = store.cells[cell_id]
            # A second yield_control() may arrive before the observer is attached.
            # Preempt the actual pending observation after the host has emitted its media.
            await asyncio.wait_for(cell.native_vm.yield_observation(), 5)
            await asyncio.wait_for(cell.changed.wait(), 5)
            assert [[item["kind"] for item in segment] for segment in cell.output_segments] == [
                ["text", "image", "audio", "text"]]
        reader = native_runtime(tmp_path, store, "reader")
        if action == "cleanup":
            await issuer.aclose()
        if action == "cancelled":
            reader.tool_context.cancel_event = asyncio.Event()
            reader.tool_context.cancel_event.set()
        result = await reader.wait(cell_id, yield_time_ms=0, native_wait=True, terminate=action != "cleanup")
        assert result.runtime_metadata["code_mode_status"] == "Script terminated"
        if action == "terminate":
            assert result.code_mode_output == [
                {"type": "input_text", "text": "pending"},
                {"type": "input_image", "image_url": image_url, "detail": "high"},
                {"type": "input_audio", "audio_url": audio_url},
                {"type": "input_text", "text": "end"},
            ]
            assert len(result.images) == len(result.audios) == 1
        else:
            assert result.code_mode_output == [] and not result.images and not result.audios
            assert result.runtime_metadata["code_mode_raw_output"] == []
            assert result.runtime_metadata["code_cell"]["output"] == []
        again = await issuer.wait(cell_id, yield_time_ms=0, native_wait=True)
        assert again.runtime_metadata["code_cell"]["error"] == f"exec cell {cell_id} not found"
    finally:
        await store.aclose()


@pytest.mark.asyncio
async def test_real_source_host_compiles_fresh_async_modules_without_node_or_invented_function_scope():
    async with session() as host:
        first, result = await run(host, "export const source_value=7; await Promise.resolve(); var module_local=8; "
            "text(this===undefined);text(source_value);text(typeof globalThis.module_local);"
            "text([typeof process,typeof require,typeof console].join(','));")
        assert text(result) == ["true", "7", "undefined", "undefined,undefined,undefined"]
        assert "Result" in result and result["Result"]["code_mode_host_duration_ns"] >= 0
        second, result = await run(host, "text(typeof source_value);text(typeof module_local);")
        assert text(result) == ["undefined", "undefined"]
        await first.aclose()
        await second.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("source,error", [
    ("import value from 'fs';", "Unsupported import in exec: fs"),
    ("await import('fs');", "unsupported import in exec"),
    ("return 7;", "Illegal return statement"),
])
async def test_real_source_host_preserves_module_import_and_return_errors(source, error):
    async with session() as host:
        cell, result = await run(host, source)
        assert error in result["Result"]["error_text"]
        await cell.aclose()


@pytest.mark.asyncio
async def test_real_source_exit_terminates_v8_without_running_catch_finally_or_late_timeouts():
    async with session() as host:
        cell, result = await run(host, "text('before');setTimeout(()=>text('late'),0);"
            "try{exit();}catch{text('caught');}finally{text('finally');}text('after');")
        assert text(result) == ["before"] and result["Result"]["error_text"] is None
        await cell.aclose()


@pytest.mark.asyncio
async def test_real_source_session_owns_store_values_beyond_removed_minicode_default_cap():
    async with session() as host:
        first, result = await run(host, "const rows=[1,2];store('rows',rows);rows.push(3);"
            "store('large','x'.repeat(9*1024*1024));text(load('rows'));text(load('large').length);")
        assert text(result) == ["[1,2]", str(9 * 1024 * 1024)]
        second, result = await run(host, "const rows=load('rows');rows.push(4);text(load('rows'));text(load('large').length);")
        assert text(result) == ["[1,2]", str(9 * 1024 * 1024)]
        await first.aclose()
        await second.aclose()


@pytest.mark.asyncio
async def test_real_source_default_resource_contract_and_unresolved_promise_termination_preserve_other_sessions():
    async with session(limits={"max_heap_size_bytes": 1024}) as left, session() as right:
        live, result = await run(left, "await new Promise(()=>{});", yield_time_ms=0)
        assert "Yielded" in result and not live.closed.is_set()
        assert "Yielded" in await live.observe(0)
        good, result = await run(right, "store('right',7);text(load('right'));")
        connection = left.connection
        assert text(result) == ["7"] and right.connection is connection
        await live.aclose()
        await left.aclose()
        assert connection.alive
        after, result = await run(right, "text(load('right'));")
        assert text(result) == ["7"]
        await good.aclose()
        await after.aclose()


@pytest.mark.asyncio
async def test_real_source_v1_delegates_keep_original_tool_identity_and_notifications():
    captured, notes = [], []
    async def invoke(request, sink):
        captured.append(request)
        await sink({"value": request["args"]["value"]})
    tool = {"name": "backend_echo", "public_name": "source_echo", "description": "Actual source declaration.",
        "parameters": {"type": "object", "properties": {"value": {"type": "string"}}}}
    async with session() as host:
        cell, result = await run(host, "text(ALL_TOOLS);notify('actual notice');text(await tools.source_echo({value:'actual value'}));",
            catalog=[tool], invoke=invoke, notify=notes.append)
        assert text(result) == ['[{"name":"source_echo","description":"Actual source declaration."}]', "actual value"]
        assert notes == ["actual notice"]
        assert len(captured) == 1 and captured[0]["name"] == "backend_echo"
        assert captured[0]["runtime_tool_call_id"] == "tool-1"
        assert captured[0]["args"] == {"value": "actual value"}
        await cell.aclose()


@pytest.mark.asyncio
async def test_real_source_cpu_bound_cell_terminates_without_stopping_other_session():
    async with session() as left, session() as right:
        busy, result = await run(left, "while(true){}", yield_time_ms=0)
        assert "Yielded" in result
        healthy, result = await run(right, "text('other session');")
        assert text(result) == ["other session"]
        await busy.aclose()
        await healthy.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("initial", [True, False])
async def test_real_source_observation_yield_preserves_the_running_cell(initial):
    async with session() as host:
        if initial:
            async def unavailable(request, sink):
                await sink({"error": "No tools in this probe"})
            cell = host.cell(invoke=unavailable, notify=lambda text: None)
            observing = asyncio.create_task(cell.execute(code="while(true){}", catalog=[], tool_call_id="yield-parent",
                yield_time_ms=30000, max_output_tokens=1000))
            await asyncio.wait_for(cell._execution_started.wait(), 5)
        else:
            cell, result = await run(host, "while(true){}", yield_time_ms=0)
            assert "Yielded" in result
            observing = asyncio.create_task(cell.observe(30000))
            await asyncio.wait_for(cell._observation_started.wait(), 5)
        await asyncio.wait_for(cell.yield_observation(initial=initial), 5)
        assert "Yielded" in await asyncio.wait_for(observing, 5)
        assert not cell.source_closed and not cell.result_seen
        await cell.aclose()


@pytest.mark.asyncio
async def test_real_harness_steer_wakes_native_initial_observation_and_retains_the_cell(tmp_path, monkeypatch):
    steer, admitted = asyncio.Event(), asyncio.Event()
    register = NativeCodeHostSession.register
    def registered(self, cell):
        register(self, cell)
        admitted.set()
    @contextmanager
    def steer_wake(self):
        try:
            yield steer
        finally:
            steer.clear()
    monkeypatch.setattr(NativeCodeHostSession, "register", registered)
    monkeypatch.setattr(TurnKernel, "steer_wake_event", steer_wake)
    model = ScriptModel("text('source pending');await new Promise(()=>{});", exec_name="exec", wait_name="wait",
        yield_time_ms=30000, terminate=True)
    model._settings = LLMSettings(api_key="source")
    running = asyncio.create_task(run_model(tmp_path, model, model_info=definition(), canonical_registry=True))
    try:
        await asyncio.wait_for(admitted.wait(), 5)
        steer.set()
        state, _, _, _, _ = await asyncio.wait_for(asyncio.shield(running), 5)
        assert state.terminal_status == "completed"
        assert model.reports[0]["status"] == "running"
        assert model.reports[0]["cell_id"] == "1" and model.reports[-1]["cell_id"] == "1"
        assert model.reports[-1]["status"] == "cancelled"
    finally:
        if not running.done():
            running.cancel()
        await asyncio.gather(running, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("original", [
    "test_ws_unload_closes_its_completed_turns_cell_and_preserves_thread_data",
    "test_ws_shutdown_waits_for_retained_cell_before_closing_its_model",
    "test_ws_model_rotation_keeps_old_adapter_until_cell_and_actual_tool_finish",
    "test_ws_pending_code_cleanup_keeps_store_source_and_original_adapter",
])
async def test_source_native_host_runs_actual_websocket_cell_ownership_contract(tmp_path, monkeypatch, original):
    async def native_stream(self, messages, tools=None, metadata=None):
        self.step += 1
        if self.step == 1:
            yield StreamEvent(StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent("start-cell", "exec", {
                "code": "text('yielded'); const result=await tools.held_process({}); text(result.content);", "yield_time_ms": 1})])
            yield StreamEvent(StreamEventType.DONE, finish_reason="tool_calls")
        else:
            yield StreamEvent(StreamEventType.TEXT_CHUNK, content="Keep the yielded code cell.", phase="final_answer")
            yield StreamEvent(StreamEventType.DONE, finish_reason="stop", end_turn=True)
    monkeypatch.setattr(ownership.CellModel, "stream_chat", native_stream)
    monkeypatch.setattr(ownership, "ToolExecTool", ExecTool)
    monkeypatch.setattr(ownership, "ToolWaitTool", WaitTool)
    await getattr(ownership, original)(tmp_path, monkeypatch)
