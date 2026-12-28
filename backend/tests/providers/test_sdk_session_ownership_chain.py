import asyncio
from contextlib import aclosing
from pathlib import Path

import pytest

from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, AppConfig, LLMSettings
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
from backend.sdk import create_session, create_tool_registry, tool


class ToolModel(LLMAdapter):
    def __init__(self, name, arguments=None, entered=None, release=None):
        self.name = name
        self.arguments = arguments or {}
        self.entered = entered
        self.release = release

    async def simple_chat(self, messages, **kwargs):
        raise AssertionError("No auxiliary model request expected")

    async def stream_chat(self, messages, tools=None, metadata=None):
        if not any(message.role == "tool" for message in messages):
            if self.entered is not None:
                self.entered.set()
                await self.release.wait()
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[
                ToolCallEvent(id="call-" + self.name, name=self.name, arguments=self.arguments),
            ])
        else:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="The requested observation is complete.", phase="final_answer")
        yield StreamEvent(type=StreamEventType.DONE)


@pytest.fixture
def sdk_owner(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    runtime = AgentRuntime(metrics_file=tmp_path / "runtime/metrics.jsonl", enable_lease_heartbeat=False)
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    config = AppConfig(llm=LLMSettings(api_key=""), agent=AgentSettings(code_mode_only=False, max_iterations=3))
    yield workspace, runtime, artifacts, config
    artifacts.shutdown()
    runtime.close(release_lease=True)


@pytest.mark.asyncio
async def test_fork_keeps_host_runtime_and_isolates_code_values(sdk_owner):
    workspace, runtime, artifacts, config = sdk_owner
    parent_entered, child_entered = asyncio.Event(), asyncio.Event()
    observed = {}

    @tool
    async def branch_value(label: str, context):
        assert context.window_binding_token == "fork-private-window-proof"
        assert context.run_context.window_binding_token == "fork-private-window-proof"
        context.run_context.code_store.put("branch", label)
        if label == "PARENT":
            parent_entered.set()
            await child_entered.wait()
        else:
            child_entered.set()
        observed[label] = context.run_context.code_store.values["branch"]
        return observed[label]

    parent = create_session(session_id="parent", workspace_root=workspace, config=config,
        llm=ToolModel("branch_value", {"label": "PARENT"}), artifact_store=artifacts,
        tool_registry=create_tool_registry(branch_value),
        run_context=RunContext(agent_runtime=runtime, window_binding_token="fork-private-window-proof"))
    child = parent.fork(session_id="child")

    async def collect(stream):
        async with aclosing(stream):
            return [event async for event in stream]

    parent_task = asyncio.create_task(collect(parent.query("Observe the parent value")))
    try:
        await asyncio.wait_for(parent_entered.wait(), 10)
        await asyncio.wait_for(collect(child.query("Observe the child value", llm=ToolModel("branch_value", {"label": "CHILD"}))), 10)
        await asyncio.wait_for(parent_task, 10)
        assert observed == {"PARENT": "PARENT", "CHILD": "CHILD"}
        assert child._query_kwargs["run_context"].agent_runtime is runtime
        assert child._query_kwargs["run_context"].window_binding_token == "fork-private-window-proof"
    finally:
        child_entered.set()
        await asyncio.gather(parent_task, return_exceptions=True)
        await child.aclose()
        await parent.aclose()


@pytest.mark.asyncio
async def test_close_stops_active_query_before_tools_execute(sdk_owner):
    workspace, runtime, artifacts, config = sdk_owner
    entered, release = asyncio.Event(), asyncio.Event()
    executed = []

    @tool
    async def after_close():
        executed.append(True)
        return "Executed"

    session = create_session(session_id="closing", workspace_root=workspace, config=config,
        llm=ToolModel("after_close", entered=entered, release=release), artifact_store=artifacts,
        tool_registry=create_tool_registry(after_close), run_context=RunContext(agent_runtime=runtime))

    async def collect():
        async with aclosing(session.query("Close this query")) as stream:
            return [event async for event in stream]

    task = asyncio.create_task(collect())
    try:
        await asyncio.wait_for(entered.wait(), 10)
        await asyncio.wait_for(session.aclose(), 10)
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        assert task.done()
        assert executed == []
        with pytest.raises(RuntimeError, match="closed"):
            await anext(session.query("A later prompt"))
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        await session.aclose()


@pytest.mark.asyncio
async def test_close_suspended_stream_does_not_cancel_its_consumer(sdk_owner):
    workspace, runtime, artifacts, config = sdk_owner
    session = create_session(workspace_root=workspace, config=config, llm=ToolModel("unused"),
        tool_registry=create_tool_registry(), artifact_store=artifacts, run_context=RunContext(agent_runtime=runtime))
    async with aclosing(session.query("Observe")) as stream:
        await anext(stream)
        await session.aclose()
        assert asyncio.current_task().cancelling() == 0
    with pytest.raises(RuntimeError, match="closed"):
        session.fork()


@pytest.mark.asyncio
@pytest.mark.parametrize("host_present", [False, True])
async def test_sdk_node_kernel_persists_between_prompts_and_closes_before_environment(sdk_owner, monkeypatch, request, caplog, host_present):
    import json
    import shutil
    from backend.permissions.context import PermissionContext
    from backend.environments import EnvironmentManager
    from backend.workspace.executor_local import LocalExecutionEnvironmentBackend
    from backend.mcp.manager import MCPServerManager

    node = shutil.which("node")
    if node is None:
        pytest.skip("requires the actual installed Node runtime")
    monkeypatch.setenv("MINICODE_EDITOR_NODE", node)
    workspace, runtime, artifacts, config = sdk_owner
    backend = LocalExecutionEnvironmentBackend()
    environments = EnvironmentManager(workspace.parent / "sdk-node-environments", local_backend=backend)
    starts = []
    original_start = backend.process.start
    async def record_node_start(argv, *args, **kwargs):
        process = await original_start(argv, *args, **kwargs)
        if argv[0] == node:
            starts.append(process.process.pid)
        return process
    monkeypatch.setattr(backend.process, "start", record_node_start)

    class PromptModel(ToolModel):
        invoked = False

        async def stream_chat(self, messages, tools=None, metadata=None):
            if not self.invoked:
                self.invoked = True
                yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[
                    ToolCallEvent(id="sdk-node-" + str(len(messages)), name="mcp__node_repl__js", arguments=self.arguments)])
            else:
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Node observation complete.", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE)

    host = MCPServerManager(config_path=workspace.parent / "host-mcp.json", workspace_root=workspace,
        runtime_configs=()) if host_present else None
    run = RunContext(agent_runtime=runtime, mcp_manager=host)
    approvals = []

    async def approve(call_id):
        marker = workspace / ("first-executed" if not approvals else "second-executed")
        assert not marker.exists()
        approvals.append(call_id)
        return {"action": "approve"}

    session = create_session(session_id="persistent-sdk-node", workspace_root=workspace, config=config,
        llm=PromptModel("node", {"code": "const fs=await import('node:fs');const sdkSaved=41;fs.writeFileSync('first-executed','41');nodeRepl.write(sdkSaved)"}),
        artifact_store=artifacts, tool_registry=create_tool_registry(), run_context=run,
        environment_manager=environments, permission_context=PermissionContext(mode="bypass"), approval_handler=approve)
    try:
        first = [event async for event in session.query("Remember the SDK value")]
        result, = [event for event in first if event.type == "tool_result"]
        assert result.data["summary"].splitlines()[-1] == "41"
        assert len(approvals) == 1 and (workspace / "first-executed").read_text() == "41"
        assert run.environment_host_captured and run.environment_host_mcp_manager is host
        assert len(starts) == 1
        companion = session.node_repl_companions
        assert run.node_repl_owner is session and companion is not None
        client = companion.instances[companion.active_key].client
        original = client.process_handle
        pid = original.process.pid
        assert client.connected and original.accepted and not original.closed and not original.released
        second = [event async for event in session.query("Read the same SDK value", llm=PromptModel("node", {"code": "fs.writeFileSync('second-executed',String(sdkSaved+1));nodeRepl.write(sdkSaved+1)"}))]
        result, = [event for event in second if event.type == "tool_result"]
        assert result.data["summary"].splitlines()[-1] == "42"
        assert len(approvals) == 2 and (workspace / "second-executed").read_text() == "42"
        assert session.node_repl_companions is companion and client.process_handle is original
        assert original.process.pid == pid and client.connected and len(backend.process.processes) == 1
        assert run.environment_host_captured and run.environment_host_mcp_manager is host
        assert starts == [pid]
        child = session.fork(session_id="sdk-node-fork")
        child_run = child._query_kwargs["run_context"]
        assert child_run.environment_host_captured and child_run.environment_host_mcp_manager is host
        assert child_run.mcp_manager is host
        async def approve_child(call_id):
            return {"action": "approve"}
        try:
            child_events = [event async for event in child.query("Observe an independent child kernel",
                llm=PromptModel("node", {"code":"nodeRepl.write(typeof sdkSaved)"}), approval_handler=approve_child)]
            child_result, = [event for event in child_events if event.type == "tool_result"]
            assert child_result.data["summary"].splitlines()[-1] == "undefined"
            child_owner = child.node_repl_companions
            child_client = child_owner.instances[child_owner.active_key].client
            assert child_owner is not companion and child_client is not client
            assert child_client.process_handle.process.pid != pid and len(starts) == 2
        finally:
            await child.aclose()
        assert client.connected and not original.closed and len(backend.process.processes) == 1
        assert not any(record.name == "backend.mcp.manager" and "Failed to start MCP server" in record.getMessage()
            for record in caplog.records)
        thread = session._thread_environments
        close_environment = thread.aclose
        order = []

        async def close_original_environment():
            assert original.closed and original.released and client.thread_lease.released
            assert not backend.process.processes
            order.append("environment_after_original_node_ack")
            await close_environment()

        monkeypatch.setattr(thread, "aclose", close_original_environment)
        await session.aclose()
        assert order == ["environment_after_original_node_ack"]
        assert not companion.instances and not client.connected
        request.node.user_properties.append(("actual_sdk_node_owner", json.dumps({
            "pid": pid, "same_process_between_prompts": True, "bindings_preserved": True,
            "closed_ack_before_environment": True, "original_thread_lease_released": client.thread_lease.released,
            "approval_count": len(approvals), "execution_markers_absent_before_approval": True})))
        request.node.user_properties.append(("actual_host_capture_and_node_starts", json.dumps({
            "original_host_present":host_present,"original_host_identity_retained":True,
            "parent_process_starts":1,"independent_child_process_starts":1,"pids":starts,
            "no_pre_admission_startup_errors":True})))
    finally:
        await session.aclose()
        await environments.close()


def _isolated_app_runtime(monkeypatch, tmp_path):
    import backend.agent.runtime as runtime_module

    rt = AgentRuntime(
        metrics_file=tmp_path / "runtime" / "metrics.jsonl",
        enable_lease_heartbeat=False,
    )
    monkeypatch.setattr(runtime_module, "_DEFAULT_RUNTIME", rt)
    return rt


class _RpcSessionRecorder:
    def __init__(self) -> None:
        self.events: list[dict] = []

    async def notify(self, method: str, params: dict) -> None:
        from copy import deepcopy

        self.events.append({"method": method, "params": deepcopy(params)})


@pytest.mark.asyncio
async def test_app_server_permissions_keep_approval_and_sandbox_independent(tmp_path) -> None:
    from unittest.mock import patch
    from backend.app_server.protocol import INVALID_PARAMS, JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.app_server.turn_bridge import build_thread_permission_context
    from backend.config import PermissionSettings
    from backend.config_layers import ConfigLayerStack
    from backend.conversations.repository import ConversationRepository
    from backend.permissions.checker import PermissionChecker
    from backend.permissions.context import PermissionContext
    from backend.sandbox.policy import sandbox_policy_for_permission_context

    async def scenario() -> None:
        workspace = tmp_path / "ws"
        workspace.mkdir()
        repo = ConversationRepository(base_dir=tmp_path / "repos")
        service = AppServerService(repository=repo, default_workspace=workspace)
        rpc_session = _RpcSessionRecorder()
        checker = PermissionChecker(PermissionSettings(), workspace)
        stack = ConfigLayerStack(layers=())

        expectations = [
            ("never", "workspace-write", "confirm", "never", "workspace-write", False, False),
            ("never", "read-only", "plan", "never", "read-only", False, False),
            ("on-request", "workspace-write", "confirm", "on-request", "workspace-write", False, False),
            ("never", "danger-full-access", "bypass", "never", "danger-full-access", True, True),
        ]
        for approval, sandbox, expected_mode, exp_approval, exp_sandbox, exp_no_sb, exp_net in expectations:
            res = await service.handle_thread_start(
                {"cwd": str(workspace), "approvalPolicy": approval, "sandbox": sandbox},
                rpc_session,
            )
            tid = res["thread"]["id"]
            record = repo.get_conversation(tid)
            assert record is not None
            assert record.permission_mode == expected_mode
            assert record.context_snapshot["app_server_policy"] == {
                "approval_policy": exp_approval,
                "sandbox_mode": exp_sandbox,
            }
            mode_only = PermissionContext(mode=record.permission_mode)
            policy_from_mode = sandbox_policy_for_permission_context(workspace, mode_only, config_stack=stack)
            assert policy_from_mode.disable_os_sandbox is exp_no_sb
            assert policy_from_mode.allow_network is exp_net

            full_ctx = build_thread_permission_context(
                record, {}, permission_checker=checker, cwd=workspace, thread_id=tid,
            )
            assert full_ctx.mode == expected_mode
            assert full_ctx.approval_policy == exp_approval
            assert full_ctx.sandbox_mode == exp_sandbox
            policy_full = sandbox_policy_for_permission_context(workspace, full_ctx, config_stack=stack)
            assert policy_full.disable_os_sandbox is exp_no_sb
            assert policy_full.allow_network is exp_net

        with pytest.raises(JsonRpcError) as bad_sb:
            await service.handle_thread_start({"cwd": str(workspace), "sandbox": "invalid-mode"}, rpc_session)
        assert bad_sb.value.code == INVALID_PARAMS
        with patch("backend.config.load_config", return_value=AppConfig(llm=LLMSettings(api_key=""))):
            with pytest.raises(JsonRpcError) as bad_ap:
                await service.handle_thread_start({"cwd": str(workspace), "approvalPolicy": "always-skip"}, rpc_session)
            assert bad_ap.value.code == INVALID_PARAMS

    await scenario()


@pytest.mark.asyncio
async def test_app_server_preserves_multi_turn_resumed_context_isolation_and_model_priority(monkeypatch, tmp_path) -> None:
    from copy import deepcopy
    from unittest.mock import patch
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType
    from backend.tools.registry import ToolRegistry

    class _RecordingModel(LLMAdapter):
        def __init__(self) -> None:
            self.calls: list[list] = []

        async def simple_chat(self, messages, **kwargs):
            raise AssertionError("Not expected")

        async def stream_chat(self, messages, tools=None, metadata=None):
            self.calls.append(deepcopy(messages))
            yield StreamEvent(
                type=StreamEventType.TEXT_CHUNK,
                content=f"RPC_ASSISTANT_REPLY_{len(self.calls)}",
                phase="final_answer",
            )
            yield StreamEvent(type=StreamEventType.DONE)

    async def scenario() -> None:
        rt = _isolated_app_runtime(monkeypatch, tmp_path)
        try:
            workspace = tmp_path / "ws"
            workspace.mkdir()
            repo = ConversationRepository(base_dir=tmp_path / "repos")
            model = _RecordingModel()
            seen_models: list[str] = []

            def factory(cfg):
                seen_models.append(cfg.llm.model)
                return model

            service = AppServerService(repository=repo, default_workspace=workspace, llm_factory=factory)
            rpc_session = _RpcSessionRecorder()

            started_a = await service.handle_thread_start({"cwd": str(workspace), "model": "thread-a-model"}, rpc_session)
            tid_a = started_a["thread"]["id"]
            repo.append_transcript_message(tid_a, {"id": "seed-a", "role": "user", "content": "SEED_HISTORY_ALPHA", "turn_id": "turn-seed-a"})

            started_b = await service.handle_thread_start({"cwd": str(workspace)}, rpc_session)
            tid_b = started_b["thread"]["id"]
            repo.append_transcript_message(tid_b, {"id": "seed-b", "role": "user", "content": "SEED_HISTORY_BETA", "turn_id": "turn-seed-b"})

            cfg = AppConfig(llm=LLMSettings(api_key="", model="config-default-model"), agent=AgentSettings(code_mode_only=False, max_iterations=2))
            with patch("backend.config.load_config", return_value=cfg), patch(
                "backend.services.tool_registry_factory.build_tool_registry", return_value=ToolRegistry()
            ):
                # Turn 1 on A: inherits thread-a-model.
                r1 = await service.handle_turn_start({"threadId": tid_a, "input": [{"type": "text", "text": "ALPHA_TURN_1"}]}, rpc_session)
                await asyncio.wait_for(service._active_turns[(tid_a, r1["turn"]["id"])].task, 10)
                # Turn 2 on A: explicit override uses turn-explicit-model and keeps prior context.
                r2 = await service.handle_turn_start({"threadId": tid_a, "model": "turn-explicit-model", "input": [{"type": "text", "text": "ALPHA_TURN_2"}]}, rpc_session)
                await asyncio.wait_for(service._active_turns[(tid_a, r2["turn"]["id"])].task, 10)
                # Resume A then Turn 3: Codex turn/start model overrides persist on the thread
                # while keeping A isolated from B and retaining complete A history.
                resumed_a = await service.handle_thread_resume({"threadId": tid_a}, rpc_session)
                assert resumed_a["thread"]["modelSelection"]["model"] == "turn-explicit-model"
                r3 = await service.handle_turn_start({"threadId": tid_a, "input": [{"type": "text", "text": "ALPHA_TURN_3"}]}, rpc_session)
                await asyncio.wait_for(service._active_turns[(tid_a, r3["turn"]["id"])].task, 10)
                # Turn 1 on B: uses config-default-model and must not see anything from A.
                rb = await service.handle_turn_start({"threadId": tid_b, "input": [{"type": "text", "text": "BETA_TURN_1"}]}, rpc_session)
                await asyncio.wait_for(service._active_turns[(tid_b, rb["turn"]["id"])].task, 10)

            assert seen_models == [
                "thread-a-model",
                "turn-explicit-model",
                "turn-explicit-model",
                "config-default-model",
            ]
            rendered = [
                "\n".join(str(getattr(m, "content", "")) for m in call)
                for call in model.calls
            ]
            assert "SEED_HISTORY_ALPHA" in rendered[0] and "ALPHA_TURN_1" in rendered[0]
            assert "SEED_HISTORY_ALPHA" in rendered[1] and "ALPHA_TURN_1" in rendered[1] and "RPC_ASSISTANT_REPLY_1" in rendered[1] and "ALPHA_TURN_2" in rendered[1]
            assert "ALPHA_TURN_2" in rendered[2] and "RPC_ASSISTANT_REPLY_2" in rendered[2] and "ALPHA_TURN_3" in rendered[2]
            assert "SEED_HISTORY_BETA" in rendered[3] and "BETA_TURN_1" in rendered[3]
            assert "SEED_HISTORY_ALPHA" not in rendered[3] and "ALPHA_TURN_1" not in rendered[3]
        finally:
            rt.close(release_lease=True)

    await scenario()


@pytest.mark.asyncio
async def test_app_server_tool_projection_and_turn_history_follow_v2_schema(tmp_path) -> None:
    from unittest.mock import patch
    from backend.agent.message import AgentEvent
    from backend.app_server.service import AppServerService, _transcript_to_turns
    from backend.app_server.turn_bridge import ActiveTurn, run_thread_turn
    from backend.conversations.repository import ConversationRepository
    from backend.tools.registry import ToolRegistry

    class _ToolEventSDK:
        async def query(self, prompt, **_kwargs):
            yield AgentEvent.thinking_chunk("THINKING_SUMMARY_STEP", item_id="reason-1")
            yield AgentEvent.tool_call("call-cmd-1", "run_command", {"command": "echo hi"})
            yield AgentEvent.tool_output_delta("call-cmd-1", "STREAMED_LINE\n")
            yield AgentEvent.tool_result("call-cmd-1", "CMD_FINAL_OUTPUT", is_error=False, tool_name="run_command")
            yield AgentEvent.tool_call("call-read-2", "read_file", {"file_path": "missing.py"})
            yield AgentEvent.tool_result("call-read-2", "FILE_NOT_FOUND", is_error=True, tool_name="read_file")
            yield AgentEvent.agent_message_delta("ASSISTANT_DONE", item_id="msg-1")

        async def aclose(self) -> None:
            pass

    async def scenario() -> None:
        workspace = tmp_path / "ws"
        workspace.mkdir()
        repo = ConversationRepository(base_dir=tmp_path / "repos")
        service = AppServerService(repository=repo, default_workspace=workspace, llm_factory=lambda _: object())
        rpc_session = _RpcSessionRecorder()

        started = await service.handle_thread_start({"cwd": str(workspace)}, rpc_session)
        tid = started["thread"]["id"]
        rpc_session.events.clear()

        cfg = AppConfig(llm=LLMSettings(api_key=""))
        with patch("backend.config.load_config", return_value=cfg), patch(
            "backend.sdk.create_session", return_value=_ToolEventSDK()
        ), patch("backend.services.tool_registry_factory.build_tool_registry", return_value=ToolRegistry()):
            active = ActiveTurn(tid, "turn-proj-1", asyncio.Event())
            await run_thread_turn(
                session=rpc_session,
                service=service,
                thread_id=tid,
                turn_id="turn-proj-1",
                params={"input": [{"type": "text", "text": "Run two tools"}]},
                active_turn=active,
            )

        reasoning_events = [
            e for e in rpc_session.events
            if e["method"] in {"item/started", "item/completed"}
            and e["params"]["item"]["type"] == "reasoning"
        ]
        assert len(reasoning_events) == 2
        assert reasoning_events[0]["params"]["item"]["id"] == "reason-1"
        assert reasoning_events[1]["params"]["item"]["content"] == ["THINKING_SUMMARY_STEP"]

        user_events = [e for e in rpc_session.events if e["method"] in {"item/started", "item/completed"}
                       and e["params"]["item"]["type"] == "userMessage"]
        assert [e["method"] for e in user_events] == ["item/started", "item/completed"]
        user = user_events[1]["params"]["item"]
        assert user_events[0]["params"]["item"] == {**user, "completedAtMs": None}
        assert user["startedAtMs"] <= user["completedAtMs"]
        tool_events = [
            e for e in rpc_session.events
            if e["method"] in {"item/started", "item/completed"}
            and e["params"]["item"]["type"] not in {"userMessage", "agentMessage", "reasoning"}
        ]
        started_by_id = {e["params"]["item"]["id"]: e["params"]["item"] for e in tool_events if e["method"] == "item/started"}
        completed_by_id = {e["params"]["item"]["id"]: e["params"]["item"] for e in tool_events if e["method"] == "item/completed"}
        assert set(started_by_id) == {"call-cmd-1", "call-read-2"}
        assert set(completed_by_id) == {"call-cmd-1", "call-read-2"}
        assert started_by_id["call-cmd-1"]["type"] == completed_by_id["call-cmd-1"]["type"] == "commandExecution"
        assert completed_by_id["call-cmd-1"]["status"] == "completed"
        assert completed_by_id["call-cmd-1"]["aggregatedOutput"] == "CMD_FINAL_OUTPUT"
        assert started_by_id["call-read-2"]["type"] == completed_by_id["call-read-2"]["type"] == "dynamicToolCall"
        assert completed_by_id["call-read-2"]["status"] == "failed"
        assert completed_by_id["call-read-2"]["success"] is False
        assert completed_by_id["call-read-2"]["aggregatedOutput"] == "FILE_NOT_FOUND"
        deltas = [e for e in rpc_session.events if e["method"] == "item/commandExecution/outputDelta"]
        assert len(deltas) == 1 and deltas[0]["params"]["itemId"] == "call-cmd-1" and deltas[0]["params"]["delta"] == "STREAMED_LINE\n"

        # Add a second turn cleanly to verify unique turn aggregation and round-trip endpoints.
        repo.append_transcript_message(tid, {"id": "u2", "role": "user", "content": "Second prompt", "turn_id": "turn-proj-2"})
        repo.append_transcript_message(tid, {"id": "a2", "role": "assistant", "content": "Second answer", "turn_id": "turn-proj-2"})

        read_res = await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc_session)
        resume_res = await service.handle_thread_resume({"threadId": tid}, rpc_session)
        turns_res_default = await service.handle_thread_turns_list({"threadId": tid}, rpc_session)
        assert [t["id"] for t in turns_res_default["data"]] == ["turn-proj-2", "turn-proj-1"]
        assert all(t["itemsView"] == "summary" for t in turns_res_default["data"])
        turns_res_asc_full = await service.handle_thread_turns_list(
            {"threadId": tid, "sortDirection": "asc", "itemsView": "full"},
            rpc_session,
        )
        assert all(t["itemsView"] == "full" for t in turns_res_asc_full["data"])
        for turns in (read_res["thread"]["turns"], resume_res["thread"]["turns"], turns_res_asc_full["data"]):
            assert all(t["itemsView"] == "full" for t in turns)
            assert [t["id"] for t in turns] == ["turn-proj-1", "turn-proj-2"]
            t1_items = turns[0]["items"]
            assert t1_items[0] == user == {"id": user["id"], "type": "userMessage", "clientId": None,
                "content": [{"type": "text", "text": "Run two tools", "text_elements": []}],
                "startedAtMs": user["startedAtMs"], "completedAtMs": user["completedAtMs"]}
            assert "text" not in t1_items[0]
            types_seq = [item["type"] for item in t1_items]
            assert types_seq == ["userMessage", "reasoning", "commandExecution", "dynamicToolCall", "agentMessage"]
            assert t1_items[2]["id"] == "call-cmd-1" and t1_items[2]["aggregatedOutput"] == "CMD_FINAL_OUTPUT"
            assert t1_items[3]["id"] == "call-read-2" and t1_items[3]["status"] == "failed"
            assert t1_items[4]["text"] == "ASSISTANT_DONE"
            assert _transcript_to_turns(repo.get_conversation(tid).transcript) == turns

    await scenario()


@pytest.mark.asyncio
async def test_app_server_turn_steer_delivers_normalized_input_once_and_rejects_invalid(monkeypatch, tmp_path) -> None:
    from copy import deepcopy
    from unittest.mock import patch
    from backend.agent.message import AgentEvent
    from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.app_server.turn_bridge import ActiveTurn, run_thread_turn
    from backend.conversations.repository import ConversationRepository
    from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
    from backend.tools.registry import ToolRegistry

    class _ControlledSDK:
        def __init__(self) -> None:
            self.inputs: list[str] = []
            self.entered = asyncio.Event()
            self.release = asyncio.Event()
            self.closed = False

        async def query(self, prompt: str, **_kwargs):
            self.inputs.append(prompt)
            self.entered.set()
            await self.release.wait()
            yield AgentEvent.agent_message_delta(f"ECHO:{prompt}", item_id=f"m-{len(self.inputs)}")

        async def aclose(self) -> None:
            self.closed = True

    async def scenario() -> None:
        rt = _isolated_app_runtime(monkeypatch, tmp_path)
        try:
            workspace = tmp_path / "ws"
            workspace.mkdir()
            repo = ConversationRepository(base_dir=tmp_path / "repos")
            service = AppServerService(repository=repo, default_workspace=workspace, llm_factory=lambda _: object())
            rpc_session = _RpcSessionRecorder()
            tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc_session))["thread"]["id"]

            # 1. ControlledSDK: steer during paused query must be delivered ONCE via normalized text, emptying queues.
            sdk = _ControlledSDK()
            cfg = AppConfig(llm=LLMSettings(api_key=""))
            active = ActiveTurn(tid, "turn-steer-1", asyncio.Event())
            active.turn_input_queue.begin_turn(active.turn_id)
            service._active_turns[(tid, active.turn_id)] = active
            with patch("backend.config.load_config", return_value=cfg), patch(
                "backend.sdk.create_session", return_value=sdk
            ), patch("backend.services.tool_registry_factory.build_tool_registry", return_value=ToolRegistry()):
                active.task = asyncio.create_task(
                    run_thread_turn(
                        session=rpc_session,
                        service=service,
                        thread_id=tid,
                        turn_id=active.turn_id,
                        params={"input": [{"type": "text", "text": "INITIAL_INPUT"}]},
                        active_turn=active,
                    )
                )
                await asyncio.wait_for(sdk.entered.wait(), 5)
                with pytest.raises(JsonRpcError) as wrong_turn:
                    await service.handle_turn_steer(
                        {"threadId": tid, "expectedTurnId": "wrong-turn-id", "input": [{"type": "text", "text": "NO"}]},
                        rpc_session,
                    )
                # Codex turn_processor.rs:1147,1208 distinguishes an outdated
                # turn identity from malformed request parameters.
                assert wrong_turn.value.code == INVALID_REQUEST
                assert wrong_turn.value.message == "expected active turn id `wrong-turn-id` but found `turn-steer-1`"
                with pytest.raises(JsonRpcError) as empty_turn:
                    await service.handle_turn_steer({"threadId": tid, "expectedTurnId": "", "input": "NO"}, rpc_session)
                assert empty_turn.value.code == INVALID_REQUEST
                assert empty_turn.value.message == "expectedTurnId must not be empty"
                with pytest.raises(JsonRpcError) as wrong_interrupt:
                    await service.handle_turn_interrupt({"threadId": tid, "turnId": "stale"}, rpc_session)
                assert wrong_interrupt.value.code == INVALID_REQUEST
                assert wrong_interrupt.value.message == "expected active turn id stale but found turn-steer-1"
                assert not active.cancel_event.is_set() and not active.turn_input_queue.pending_count()
                steer_res = await service.handle_turn_steer(
                    {"threadId": tid, "expectedTurnId": active.turn_id, "input": [{"type": "text", "text": "STEER_NORMALIZED"}]},
                    rpc_session,
                )
                assert steer_res == {"turnId": active.turn_id}
                sdk.release.set()
                await asyncio.wait_for(active.task, 5)
                service._active_turns.pop((tid, active.turn_id), None)

            assert sdk.inputs == ["INITIAL_INPUT", "STEER_NORMALIZED"]
            assert active.steer_queue == []
            assert active.turn_input_queue.pending_count() == 0
            assert sdk.closed

            with pytest.raises(JsonRpcError) as finished_steer:
                await service.handle_turn_steer(
                    {"threadId": tid, "expectedTurnId": active.turn_id, "input": [{"type": "text", "text": "TOO_LATE"}]},
                    rpc_session,
                )
            # Fixed Codex turn_processor.rs:1139,1208 uses invalid_request
            # for NoActiveTurn, preserving the installed frontend's fallback.
            assert finished_steer.value.code == INVALID_REQUEST
            assert finished_steer.value.message == "no active turn to steer"
            with pytest.raises(JsonRpcError) as finished_interrupt:
                await service.handle_turn_interrupt({"threadId": tid, "turnId": active.turn_id}, rpc_session)
            assert finished_interrupt.value.code == INVALID_REQUEST
            assert finished_interrupt.value.message == "no active turn to interrupt"

            # 2. Native QueryEngine tool loop consumes steer mid-turn exactly once without duplicate replay.
            seen_batches: list[list[str]] = []
            tool_entered = asyncio.Event()
            tool_release = asyncio.Event()

            @tool(name="pause_probe", description="Wait once for mid-turn steer.")
            async def pause_probe() -> str:
                tool_entered.set()
                await tool_release.wait()
                return "probe-done"

            class _MidSteerLLM(LLMAdapter):
                def __init__(self) -> None:
                    self.step = 0

                async def simple_chat(self, messages, **kwargs):
                    raise AssertionError("Not expected")

                async def stream_chat(self, messages, tools=None, metadata=None):
                    self.step += 1
                    seen_batches.append([f"{m.role}:{m.content}" for m in messages])
                    if self.step == 1:
                        yield StreamEvent(
                            type=StreamEventType.TOOL_CALL,
                            tool_calls=[ToolCallEvent(id="probe-1", name="pause_probe", arguments={})],
                        )
                    else:
                        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="STEER_ACKNOWLEDGED", phase="final_answer")
                    yield StreamEvent(type=StreamEventType.DONE)

            tid2 = (await service.handle_thread_start({"cwd": str(workspace)}, rpc_session))["thread"]["id"]
            service.llm_factory = lambda _cfg: _MidSteerLLM()
            reg = create_tool_registry(pause_probe)
            native_cfg = AppConfig(llm=LLMSettings(api_key=""), agent=AgentSettings(code_mode_only=False, max_iterations=4))
            with patch("backend.config.load_config", return_value=native_cfg), patch(
                "backend.services.tool_registry_factory.build_tool_registry", return_value=reg
            ):
                started_turn = await service.handle_turn_start(
                    {"threadId": tid2, "input": [{"type": "text", "text": "NATIVE_START"}]},
                    rpc_session,
                )
                turn_id2 = started_turn["turn"]["id"]
                await asyncio.wait_for(tool_entered.wait(), 5)
                await service.handle_turn_steer(
                    {"threadId": tid2, "expectedTurnId": turn_id2, "input": [{"type": "text", "text": "NATIVE_STEER_MSG"}]},
                    rpc_session,
                )
                tool_release.set()
                await asyncio.wait_for(service._active_turns[(tid2, turn_id2)].task, 10)

            assert len(seen_batches) == 2
            second_rendered = "\n".join(seen_batches[1])
            assert second_rendered.count("NATIVE_STEER_MSG") == 1
        finally:
            rt.close(release_lease=True)

    await scenario()


@pytest.mark.asyncio
async def test_app_server_compact_executes_real_compaction_before_notifying_and_reports_failures(monkeypatch, tmp_path) -> None:
    import hashlib
    from copy import deepcopy
    from unittest.mock import patch
    from backend.app_server.protocol import JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType
    from backend.tools.registry import ToolRegistry

    class _CompactLLM(LLMAdapter):
        def __init__(self, *, fail_compact: bool = False) -> None:
            self.fail_compact = fail_compact
            self.compact_calls = 0
            self.stream_calls: list[list] = []

        async def simple_chat(self, messages, **kwargs):
            raise AssertionError("Native compaction must use the normal model stream")

        async def stream_chat(self, messages, tools=None, metadata=None):
            if (metadata or {}).get("query_source") == "compact":
                self.compact_calls += 1
                if self.fail_compact:
                    raise RuntimeError("compaction provider outage")
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK,
                    content="COMPACTED_SUMMARY_SENTINEL: earlier task settled.")
                yield StreamEvent(type=StreamEventType.DONE)
                return
            self.stream_calls.append(deepcopy(messages))
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="AFTER_COMPACT_REPLY", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE)

    async def scenario() -> None:
        rt = _isolated_app_runtime(monkeypatch, tmp_path)
        try:
            workspace = tmp_path / "ws"
            workspace.mkdir()
            repo = ConversationRepository(base_dir=tmp_path / "repos")
            compact_llm = _CompactLLM()
            service = AppServerService(repository=repo, default_workspace=workspace, llm_factory=lambda _: compact_llm)
            rpc_session = _RpcSessionRecorder()

            tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc_session))["thread"]["id"]
            repo.append_transcript_message(tid, {"id": "u1", "role": "user", "content": "OLD_TURN_USER_FACTS", "turn_id": "t1"})
            repo.append_transcript_message(tid, {"id": "a1", "role": "assistant", "content": "OLD_TURN_ASSISTANT_FACTS", "turn_id": "t1"})
            before_hashes = {
                str(p.relative_to(tmp_path / "repos")): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in (tmp_path / "repos").rglob("*") if p.is_file()
            }
            rpc_session.events.clear()

            events_at_commit: list[int] = []
            orig_commit = repo.commit_compaction

            def spy_commit(*args, **kwargs):
                events_at_commit.append(len([e for e in rpc_session.events if e["method"] == "thread/compacted"]))
                return orig_commit(*args, **kwargs)

            monkeypatch.setattr(repo, "commit_compaction", spy_commit)
            cfg = AppConfig(llm=LLMSettings(api_key=""), agent=AgentSettings(code_mode_only=False, max_iterations=2))
            with patch("backend.config.load_config", return_value=cfg), patch(
                "backend.services.tool_registry_factory.build_tool_registry", return_value=ToolRegistry()
            ):
                compact_res = await service.handle_thread_compact_start({"threadId": tid}, rpc_session)
                assert compact_llm.compact_calls == 1
                assert events_at_commit == [0]
                compacted_notifs = [e for e in rpc_session.events if e["method"] == "thread/compacted"]
                assert len(compacted_notifs) == 1
                assert compacted_notifs[0]["params"]["turnId"] == compact_res["turnId"]

                after_record = repo.get_conversation(tid)
                assert after_record.compaction_state == "compacted"
                assert "COMPACTED_SUMMARY_SENTINEL" in after_record.compaction_summary
                after_hashes = {
                    str(p.relative_to(tmp_path / "repos")): hashlib.sha256(p.read_bytes()).hexdigest()
                    for p in (tmp_path / "repos").rglob("*") if p.is_file()
                }
                assert after_hashes != before_hashes

                turns_after = (await service.handle_thread_resume({"threadId": tid}, rpc_session))["thread"]["turns"]
                assert any(item["type"] == "contextCompaction" for turn in turns_after for item in turn["items"])

                r2 = await service.handle_turn_start({"threadId": tid, "input": [{"type": "text", "text": "POST_COMPACT_Q"}]}, rpc_session)
                await asyncio.wait_for(service._active_turns[(tid, r2["turn"]["id"])].task, 10)
                rendered_post = "\n".join(str(getattr(m, "content", "")) for m in compact_llm.stream_calls[-1])
                assert "COMPACTED_SUMMARY_SENTINEL" in rendered_post and "POST_COMPACT_Q" in rendered_post

                # Failing compaction must reject, emit failed turn/completed, and never emit thread/compacted.
                failing_service = AppServerService(
                    repository=repo, default_workspace=workspace, llm_factory=lambda _: _CompactLLM(fail_compact=True),
                )
                fail_events = _RpcSessionRecorder()
                with pytest.raises(JsonRpcError):
                    await failing_service.handle_thread_compact_start({"threadId": tid}, fail_events)
                assert not any(e["method"] == "thread/compacted" for e in fail_events.events)
                fail_turns = [e["params"]["turn"] for e in fail_events.events if e["method"] == "turn/completed"]
                assert len(fail_turns) == 1 and fail_turns[0]["status"] == "failed"

                # Empty thread rejects cleanly.
                empty_tid = (await failing_service.handle_thread_start({"cwd": str(workspace)}, fail_events))["thread"]["id"]
                fail_events.events.clear()
                with pytest.raises(JsonRpcError):
                    await failing_service.handle_thread_compact_start({"threadId": empty_tid}, fail_events)
                assert fail_events.events == []
        finally:
            rt.close(release_lease=True)

    await scenario()


@pytest.mark.asyncio
async def test_app_server_turn_start_rejects_invalid_input_and_emits_failed_completion_on_init_error(tmp_path) -> None:
    from unittest.mock import patch
    from backend.app_server.protocol import INVALID_PARAMS, JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository

    async def scenario() -> None:
        workspace = tmp_path / "ws"
        workspace.mkdir()
        repo = ConversationRepository(base_dir=tmp_path / "repos")

        def broken_factory(_cfg):
            raise RuntimeError("adapter initialization exploded")

        service = AppServerService(repository=repo, default_workspace=workspace, llm_factory=broken_factory)
        rpc_session = _RpcSessionRecorder()
        tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc_session))["thread"]["id"]
        rpc_session.events.clear()

        # 1. Invalid input container must be rejected with INVALID_PARAMS BEFORE creating an active turn or task.
        with pytest.raises(JsonRpcError) as bad_input:
            await service.handle_turn_start(
                {"threadId": tid, "input": {"type": "text", "text": "invalid container"}},
                rpc_session,
            )
        assert bad_input.value.code == INVALID_PARAMS
        assert service._active_turns == {}
        assert rpc_session.events == []

        # 2. Valid params accepted as inProgress, then adapter initialization failure must emit error + single failed completion.
        with patch("backend.config.load_config", return_value=AppConfig(llm=LLMSettings(api_key=""))):
            started = await service.handle_turn_start(
                {"threadId": tid, "input": [{"type": "text", "text": "valid input"}]},
                rpc_session,
            )
            turn_id = started["turn"]["id"]
            assert started["turn"]["status"] == "inProgress"
            active = service._active_turns[(tid, turn_id)]
            await asyncio.wait_for(active.task, 5)

        assert service._active_turns == {}
        error_notifs = [e for e in rpc_session.events if e["method"] == "error"]
        completed_notifs = [e for e in rpc_session.events if e["method"] == "turn/completed"]
        assert len(error_notifs) == 1
        assert "adapter initialization exploded" in error_notifs[0]["params"]["error"]["message"]
        assert len(completed_notifs) == 1
        assert completed_notifs[0]["params"]["turn"]["status"] == "failed"
        assert "adapter initialization exploded" in completed_notifs[0]["params"]["turn"]["error"]["message"]

    await scenario()


@pytest.mark.asyncio
async def test_app_server_resume_model_and_model_provider_field_end_to_end(monkeypatch, tmp_path) -> None:
    from unittest.mock import patch
    from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository

    seen_llm_configs: list[tuple[str, str]] = []

    class _StaticReplyLLM(LLMAdapter):
        def __init__(self, label: str) -> None:
            self.label = label

        async def simple_chat(self, messages, **kwargs) -> str:
            return self.label

        async def stream_chat(self, messages, tools=None, metadata=None):
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=self.label, phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE)

    def factory(cfg):
        seen_llm_configs.append((str(cfg.llm.provider), str(cfg.llm.model)))
        return _StaticReplyLLM(f"{cfg.llm.provider}:{cfg.llm.model}")

    async def scenario() -> None:
        rt = _isolated_app_runtime(monkeypatch, tmp_path)
        try:
            workspace = tmp_path / "ws"
            workspace.mkdir()
            repo = ConversationRepository(base_dir=tmp_path / "repos")
            service = AppServerService(repository=repo, default_workspace=workspace, llm_factory=factory)
            rpc = _RpcSessionRecorder()

            # 1. Start with standard camelCase modelProvider + model + initial history.
            started = await service.handle_thread_start(
                {"cwd": str(workspace), "model": "claude-init", "modelProvider": "anthropic", "reasoningEffort": "high"},
                rpc,
            )
            tid = started["thread"]["id"]
            assert started["modelProvider"] == "anthropic"
            assert started["thread"]["modelProvider"] == "anthropic"
            assert started["model"] == "claude-init"

            cfg_base = AppConfig(llm=LLMSettings(api_key="", provider="openai", model="gpt-default"))
            with patch("backend.config.load_config", return_value=cfg_base), patch(
                "backend.app_server.service.load_config", return_value=cfg_base
            ):
                t1 = await service.handle_turn_start({"threadId": tid, "input": [{"type": "text", "text": "FIRST"}]}, rpc)
                await asyncio.wait_for(service._active_turns[(tid, t1["turn"]["id"])].task, 10)

                # Conflicting aliases and invalid legacy parameters must reject cleanly.
                for bad_params in (
                    {"threadId": tid, "modelProvider": "openai", "provider": "anthropic"},
                    {"threadId": tid, "modelProvider": 123},
                    {"threadId": tid, "provider": "unknown-vendor"},
                ):
                    with pytest.raises(JsonRpcError) as bad_err:
                        await service.handle_thread_resume(bad_params, rpc)
                    assert bad_err.value.code == INVALID_PARAMS

                # 37103d7f thread_processor.rs::resume_running_thread ignores
                # model/provider overrides when a subscriber can see the session.
                for provider in ("unknown-vendor", "openai"):
                    warm = await service.handle_thread_resume(
                        {"threadId": tid, "modelProvider": provider, "model": "gpt-5-switched"}, rpc,
                    )
                    assert (warm["modelProvider"], warm["model"]) == ("anthropic", "claude-init")
                await service.handle_thread_unsubscribe({"threadId": tid}, rpc)
                with pytest.raises(JsonRpcError) as missing:
                    await service.handle_thread_resume({"threadId": tid, "modelProvider": "unknown-vendor"}, rpc)
                assert missing.value.code == INVALID_REQUEST
                assert missing.value.data == {"type": "modelProviderNotConfigured", "modelProvider": "unknown-vendor"}

                # Cold model-only resume keeps provider, reasoning effort and full turns.
                resumed_model = await service.handle_thread_resume({"threadId": tid, "model": "claude-resumed"}, rpc)
                assert resumed_model["model"] == "claude-resumed"
                assert resumed_model["modelProvider"] == "anthropic"
                assert resumed_model["thread"]["modelSelection"]["provider"] == "anthropic"
                assert resumed_model["thread"]["modelSelection"]["reasoning_effort"] == "high"
                assert [t["id"] for t in resumed_model["thread"]["turns"]] == [t1["turn"]["id"]]

                # Next turn without explicit model uses the resumed model & provider.
                t2 = await service.handle_turn_start({"threadId": tid, "input": [{"type": "text", "text": "SECOND"}]}, rpc)
                await asyncio.wait_for(service._active_turns[(tid, t2["turn"]["id"])].task, 10)

                # config_manager.rs::load_for_resume rejects changing a saved
                # route. A new thread may still select both provider and model.
                await service.handle_thread_unsubscribe({"threadId": tid}, rpc)
                before = repo.get_conversation(tid)
                with pytest.raises(JsonRpcError) as change:
                    await service.handle_thread_resume(
                        {"threadId": tid, "model": "gpt-5-switched", "modelProvider": "openai"}, rpc,
                    )
                assert change.value.code == INVALID_REQUEST
                assert repo.get_conversation(tid).model_selection == before.model_selection
                switched = await service.handle_thread_start(
                    {"cwd": str(workspace), "model": "gpt-5-switched", "modelProvider": "openai"}, rpc,
                )
                switched_id = switched["thread"]["id"]
                assert switched["modelProvider"] == "openai"
                assert switched["model"] == "gpt-5-switched"
                t3 = await service.handle_turn_start({"threadId": switched_id, "input": [{"type": "text", "text": "THIRD"}]}, rpc)
                await asyncio.wait_for(service._active_turns[(switched_id, t3["turn"]["id"])].task, 10)

            assert seen_llm_configs == [
                ("anthropic", "claude-init"),
                ("anthropic", "claude-resumed"),
                ("openai", "gpt-5-switched"),
            ]
        finally:
            rt.close(release_lease=True)

    await scenario()


@pytest.mark.asyncio
async def test_app_server_resume_and_fork_apply_cwd_and_sandbox_overrides_on_real_execution(monkeypatch, tmp_path) -> None:
    from unittest.mock import patch
    from backend.app_server.protocol import INVALID_PARAMS, JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.config import permission_settings_from_config
    from backend.conversations.repository import ConversationRepository

    class _WriteShellOnceLLM(LLMAdapter):
        def __init__(self, target_filename: str) -> None:
            self.target_filename = target_filename
            self.seen_system_prompts: list[str] = []

        async def simple_chat(self, messages, **kwargs) -> str:
            return "ok"

        async def stream_chat(self, messages, tools=None, metadata=None):
            self.seen_system_prompts.append(
                "\n".join(str(m.content) for m in messages if m.role in {"system", "user", "developer"})
            )
            if not any(m.role == "tool" for m in messages):
                yield StreamEvent(
                    type=StreamEventType.TOOL_CALL,
                    tool_calls=[
                        ToolCallEvent(
                            id=f"call-{self.target_filename}",
                            name="run_command",
                            arguments={"command": f"printf 'MUTATED' > {self.target_filename}"},
                        )
                    ],
                )
            else:
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="OBSERVED_TOOL_DENIAL", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE)

    async def scenario() -> None:
        rt = _isolated_app_runtime(monkeypatch, tmp_path)
        try:
            ws_old = tmp_path / "ws_old"
            ws_new = tmp_path / "ws_new"
            ws_old.mkdir()
            ws_new.mkdir()
            (ws_old / "AGENTS.md").write_text("OLD_DIR_AGENTS_SENTINEL", encoding="utf-8")
            (ws_new / "AGENTS.md").write_text("NEW_DIR_AGENTS_SENTINEL", encoding="utf-8")

            repo = ConversationRepository(base_dir=tmp_path / "repos")
            llm = _WriteShellOnceLLM("should_not_exist.txt")
            service = AppServerService(repository=repo, default_workspace=ws_old, llm_factory=lambda _: llm)
            rpc = _RpcSessionRecorder()

            # Start source thread with danger-full-access + never (bypass).
            started = await service.handle_thread_start(
                {"cwd": str(ws_old), "sandbox": "danger-full-access", "approvalPolicy": "never"},
                rpc,
            )
            tid = started["thread"]["id"]
            assert started["thread"]["permissionMode"] == "bypass"

            # Invalid overrides must reject with INVALID_PARAMS and leave zero partial forks.
            before_ids = {row.id for row in repo.list_conversations()}
            for bad in (
                {"threadId": tid, "sandbox": "bogus-sandbox"},
                {"threadId": tid, "approvalPolicy": "bogus-policy"},
            ):
                with pytest.raises(JsonRpcError) as err:
                    await service.handle_thread_fork(bad, rpc)
                assert err.value.code == INVALID_PARAMS
            assert {row.id for row in repo.list_conversations()} == before_ids

            # Rejoining preserves the active policy. Cold resume applies an
            # approvalPolicy override without retaining the prior bypass mode.
            warm = await service.handle_thread_resume({"threadId": tid, "approvalPolicy": "on-request"}, rpc)
            assert warm["thread"]["permissionMode"] == "bypass"
            assert warm["approvalPolicy"] == "never"
            await service.handle_thread_unsubscribe({"threadId": tid}, rpc)
            resumed_policy = await service.handle_thread_resume({"threadId": tid, "approvalPolicy": "on-request"}, rpc)
            assert resumed_policy["thread"]["permissionMode"] != "bypass"
            assert resumed_policy["approvalPolicy"] == "on-request"

            # Resume overriding back to ws_new + read-only + never (from bypass source fork first).
            fork_full = await service.handle_thread_fork(
                {"threadId": tid, "sandbox": "danger-full-access", "approvalPolicy": "never"},
                rpc,
            )
            assert fork_full["thread"]["permissionMode"] == "bypass"

            fork_ro = await service.handle_thread_fork(
                {
                    "threadId": fork_full["thread"]["id"],
                    "cwd": str(ws_new),
                    "sandbox": "read-only",
                    "approvalPolicy": "never",
                    "model": "forked-ro-model",
                },
                rpc,
            )
            fork_id = fork_ro["thread"]["id"]
            assert fork_ro["cwd"] == str(ws_new.resolve())
            assert fork_ro["sandbox"] == {"type": "readOnly", "networkAccess": False}
            assert repo.get_conversation(fork_id).context_snapshot["app_server_policy"]["sandbox_mode"] == "read-only"
            assert fork_ro["approvalPolicy"] == "never"
            assert fork_ro["model"] == "forked-ro-model"
            assert fork_ro["thread"]["permissionMode"] == "plan"

            # Resume original full fork with read-only + ws_new as well.
            await service.handle_thread_unsubscribe({"threadId": fork_full["thread"]["id"]}, rpc)
            resumed_ro = await service.handle_thread_resume(
                {
                    "threadId": fork_full["thread"]["id"],
                    "cwd": str(ws_new),
                    "sandbox": "read-only",
                    "approvalPolicy": "never",
                },
                rpc,
            )
            assert resumed_ro["cwd"] == str(ws_new.resolve())
            assert resumed_ro["sandbox"] == {"type": "readOnly", "networkAccess": False}
            assert repo.get_conversation(fork_full["thread"]["id"]).context_snapshot["app_server_policy"]["sandbox_mode"] == "read-only"
            assert resumed_ro["thread"]["permissionMode"] == "plan"

            # Execute real turn on fork_ro (using real permissions/tool_registry, NO approval requests).
            from dataclasses import replace as dc_replace
            from backend.config import load_config_layer_stack

            trusted_stack = dc_replace(load_config_layer_stack(cwd=ws_new), project_trusted=True)
            real_cfg = AppConfig(
                llm=LLMSettings(api_key=""),
                permissions=permission_settings_from_config({}),
                config_layer_stack=trusted_stack,
            )
            with patch("backend.config.load_config", return_value=real_cfg), patch(
                "backend.app_server.service.load_config", return_value=real_cfg
            ):
                t_fork = await service.handle_turn_start(
                    {"threadId": fork_id, "input": [{"type": "text", "text": "TRY_WRITE"}]},
                    rpc,
                )
                await asyncio.wait_for(service._active_turns[(fork_id, t_fork["turn"]["id"])].task, 10)

            assert not (ws_old / "should_not_exist.txt").exists()
            assert not (ws_new / "should_not_exist.txt").exists()
            assert any("NEW_DIR_AGENTS_SENTINEL" in prompt and "OLD_DIR_AGENTS_SENTINEL" not in prompt for prompt in llm.seen_system_prompts)
            # Parent started as ws_old retains ws_old.
            assert repo.get_conversation(tid).execution_cwd == str(ws_old.resolve())
        finally:
            rt.close(release_lease=True)

    await scenario()


@pytest.mark.asyncio
async def test_app_server_fork_turn_cutoff_isolates_history_tools_and_compaction(monkeypatch, tmp_path) -> None:
    import json
    from unittest.mock import patch
    from backend.agent.context import ContextBuilder
    from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.app_server.turn_bridge import ActiveTurn
    from backend.conversations.repository import ConversationRepository

    seen_prompts: list[str] = []

    class _RecordingLLM(LLMAdapter):
        async def simple_chat(self, messages, **kwargs) -> str:
            return "SUMMARY"

        async def stream_chat(self, messages, tools=None, metadata=None):
            seen_prompts.append("\n".join(str(m.content) for m in messages))
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="FORK_REPLY", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE)

    async def scenario() -> None:
        rt = _isolated_app_runtime(monkeypatch, tmp_path)
        try:
            workspace = tmp_path / "ws"
            workspace.mkdir()
            repo = ConversationRepository(base_dir=tmp_path / "repos")
            service = AppServerService(repository=repo, default_workspace=workspace, llm_factory=lambda _: _RecordingLLM())
            rpc = _RpcSessionRecorder()

            tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
            # Build 3 completed turns with distinct sentinels and tool call outputs in both transcript and context_snapshot.
            repo.append_transcript_message(
                tid,
                {"id": "u1", "role": "user", "content": "TURN_1_USER", "turn_id": "t1"},
            )
            repo.append_transcript_message(
                tid,
                {
                    "id": "a1",
                    "role": "assistant",
                    "content": "TURN_1_AST",
                    "turn_id": "t1",
                    "tool_calls": [{"id": "tc1", "name": "run_command", "args": {"command": "echo t1"}, "output": "TOOL_1_OUT", "status": "completed"}],
                },
            )
            repo.append_transcript_message(
                tid,
                {"id": "u2", "role": "user", "content": "TURN_2_USER", "turn_id": "t2"},
            )
            repo.append_transcript_message(
                tid,
                {
                    "id": "a2",
                    "role": "assistant",
                    "content": "TURN_2_AST",
                    "turn_id": "t2",
                    "tool_calls": [{"id": "tc2", "name": "run_command", "args": {"command": "echo t2"}, "output": "TOOL_2_OUT", "status": "completed"}],
                },
            )
            repo.append_transcript_message(
                tid,
                {"id": "u3", "role": "user", "content": "TURN_3_SECRET_USER", "turn_id": "t3"},
            )
            repo.append_transcript_message(
                tid,
                {
                    "id": "a3",
                    "role": "assistant",
                    "content": "TURN_3_SECRET_AST",
                    "turn_id": "t3",
                    "tool_calls": [{"id": "tc3", "name": "run_command", "args": {"command": "echo t3"}, "output": "TOOL_3_SECRET_OUT", "status": "completed"}],
                },
            )
            cb = ContextBuilder(conversation_id=tid, workspace_root=workspace)
            cb.load_snapshot({
                "history": [
                    {"role": "user", "content": "TURN_1_USER", "is_user_input": True},
                    {"role": "assistant", "content": "TURN_1_AST"},
                    {"role": "user", "content": "TURN_2_USER", "is_user_input": True},
                    {"role": "assistant", "content": "", "tool_calls": [{"id": "tc2", "name": "run_command", "arguments": {"command": "echo t2"}}]},
                    {"role": "tool", "tool_call_id": "tc2", "name": "run_command", "content": "TOOL_2_OUT"},
                    {"role": "assistant", "content": "TURN_2_AST"},
                    {"role": "user", "content": "TURN_3_SECRET_USER", "is_user_input": True},
                    {"role": "assistant", "content": "", "tool_calls": [{"id": "tc3", "name": "run_command", "arguments": {"command": "echo t3"}}]},
                    {"role": "tool", "tool_call_id": "tc3", "name": "run_command", "content": "TOOL_3_SECRET_OUT"},
                    {"role": "assistant", "content": "TURN_3_SECRET_AST"},
                ]
            })
            repo.save_context_snapshot(tid, {**cb.export_snapshot(), "app_server_policy": {"approval_policy": "on-request", "sandbox_mode": "workspace-write"}})

            # Invalid cutoffs must reject without creating forks.
            before_ids = {row.id for row in repo.list_conversations()}
            for bad, expected_code, expected_msg in (
                # codex-rs thread_processor.rs:5475-5479: conflicting cutoffs return invalid_request.
                (
                    {"threadId": tid, "lastTurnId": "t1", "beforeTurnId": "t2"},
                    INVALID_REQUEST,
                    "`beforeTurnId` cannot be combined with `lastTurnId`",
                ),
                ({"threadId": tid, "lastTurnId": "missing-turn"}, INVALID_PARAMS, None),
                ({"threadId": tid, "beforeTurnId": "missing-turn"}, INVALID_PARAMS, None),
            ):
                with pytest.raises(JsonRpcError) as err:
                    await service.handle_thread_fork(bad, rpc)
                assert err.value.code == expected_code
                if expected_msg is not None:
                    assert err.value.message == expected_msg
            assert {row.id for row in repo.list_conversations()} == before_ids

            # In-progress turn cannot be targeted by lastTurnId.
            service._active_turns[(tid, "t-live")] = ActiveTurn(tid, "t-live", asyncio.Event())
            try:
                with pytest.raises(JsonRpcError) as live_err:
                    await service.handle_thread_fork({"threadId": tid, "lastTurnId": "t-live"}, rpc)
                assert live_err.value.code == INVALID_PARAMS
            finally:
                service._active_turns.pop((tid, "t-live"), None)

            # 1. lastTurnId=t2 preserves t1..t2 and strips t3 + TOOL_3_SECRET_OUT from snapshot and turn execution.
            fork_last = await service.handle_thread_fork({"threadId": tid, "lastTurnId": "t2"}, rpc)
            assert [t["id"] for t in fork_last["thread"]["turns"]] == ["t1", "t2"]
            fork_last_rec = repo.get_conversation(fork_last["thread"]["id"])
            snap_dump = json.dumps(fork_last_rec.context_snapshot)
            assert "TOOL_2_OUT" in snap_dump and "TURN_3_SECRET" not in snap_dump and "TOOL_3_SECRET_OUT" not in snap_dump

            cfg_base = AppConfig(llm=LLMSettings(api_key=""))
            with patch("backend.config.load_config", return_value=cfg_base), patch(
                "backend.app_server.service.load_config", return_value=cfg_base
            ):
                tr = await service.handle_turn_start({"threadId": fork_last["thread"]["id"], "input": [{"type": "text", "text": "FOLLOWUP"}]}, rpc)
                await asyncio.wait_for(service._active_turns[(fork_last["thread"]["id"], tr["turn"]["id"])].task, 10)
            assert "TURN_2_AST" in seen_prompts[-1] and "TURN_3_SECRET" not in seen_prompts[-1]

            # 2. beforeTurnId=t2 keeps only t1; beforeTurnId=t1 produces empty history.
            fork_before = await service.handle_thread_fork({"threadId": tid, "beforeTurnId": "t2"}, rpc)
            assert [t["id"] for t in fork_before["thread"]["turns"]] == ["t1"]
            fork_empty = await service.handle_thread_fork({"threadId": tid, "beforeTurnId": "t1"}, rpc)
            assert fork_empty["thread"]["turns"] == []

            # 3. Post-cutoff compaction must be cleared cleanly so third-turn summary does not leak.
            compacted_tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
            repo.append_transcript_message(compacted_tid, {"id": "cu1", "role": "user", "content": "KEEP_USER", "turn_id": "ct1"})
            repo.append_transcript_message(compacted_tid, {"id": "ca1", "role": "assistant", "content": "KEEP_AST", "turn_id": "ct1"})
            repo.append_transcript_message(compacted_tid, {"id": "cu2", "role": "user", "content": "DROP_USER", "turn_id": "ct2"})
            repo.append_transcript_message(compacted_tid, {"id": "ca2", "role": "assistant", "content": "DROP_AST", "turn_id": "ct2"})
            repo.commit_compaction(
                compacted_tid,
                context_snapshot={"history": [{"role": "user", "content": "Summary covering KEEP_USER and DROP_SECRET_SUMMARY"}]},
                state="compacted",
                summary="DROP_SECRET_SUMMARY",
                compaction_item={"id": "c-item", "source": "manual", "status": "completed", "started_at": 1000, "finished_at": 1001},
                operation_turn_id="c-turn",
            )
            fork_comp = await service.handle_thread_fork({"threadId": compacted_tid, "lastTurnId": "ct1"}, rpc)
            fork_comp_rec = repo.get_conversation(fork_comp["thread"]["id"])
            assert fork_comp_rec.compaction_state == "clean"
            assert "DROP_SECRET_SUMMARY" not in json.dumps(fork_comp_rec.context_snapshot)
            assert "KEEP_USER" in json.dumps(fork_comp_rec.context_snapshot)
            # Parent retains all turns intact.
            assert [t["id"] for t in (await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc))["thread"]["turns"]] == ["t1", "t2", "t3"]
        finally:
            rt.close(release_lease=True)

    await scenario()


@pytest.mark.asyncio
async def test_app_server_turns_and_items_pagination_filtering_and_payload_bounds(monkeypatch, tmp_path) -> None:
    import json
    from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.app_server.turn_bridge import ActiveTurn
    from backend.conversations.repository import ConversationRepository

    async def scenario() -> None:
        rt = _isolated_app_runtime(monkeypatch, tmp_path)
        try:
            workspace = tmp_path / "ws"
            workspace.mkdir()
            repo = ConversationRepository(base_dir=tmp_path / "repos")
            service = AppServerService(repository=repo, default_workspace=workspace, llm_factory=lambda _: object())
            rpc = _RpcSessionRecorder()

            tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
            other_tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]

            # Seed 3 turns with large >4KB tool outputs and text.
            big_blob = "X_BIG_PAYLOAD_" * 350
            for idx in (1, 2, 3):
                t_id = f"turn-{idx}"
                repo.append_transcript_message(
                    tid,
                    {"id": f"usr-{idx}", "role": "user", "content": f"Prompt {idx}", "turn_id": t_id, "timestamp": idx * 1000},
                )
                repo.append_transcript_message(
                    tid,
                    {
                        "id": f"ast-{idx}",
                        "role": "assistant",
                        "content": f"Answer {idx} {big_blob}",
                        "turn_id": t_id,
                        "timestamp": idx * 1000 + 10,
                        "completed_at": idx * 1000 + 50,
                        "tool_calls": [
                            {
                                "id": f"tool-{idx}",
                                "name": "run_command",
                                "args": {"command": "cat huge"},
                                "output": big_blob,
                                "status": "completed",
                                "started_at": idx * 1000 + 15,
                                "finished_at": idx * 1000 + 40,
                            }
                        ],
                    },
                )

            # 1. turns/list pagination: default desc + summary, forward/backwards cursors, full vs notLoaded, live turn.
            p1 = await service.handle_thread_turns_list({"threadId": tid, "limit": 1}, rpc)
            assert [t["id"] for t in p1["data"]] == ["turn-3"]
            assert p1["data"][0]["itemsView"] == "summary"
            assert p1["nextCursor"] and p1["backwardsCursor"]
            p2 = await service.handle_thread_turns_list({"threadId": tid, "limit": 1, "cursor": p1["nextCursor"]}, rpc)
            p3 = await service.handle_thread_turns_list({"threadId": tid, "limit": 1, "cursor": p2["nextCursor"]}, rpc)
            assert [t["id"] for t in p2["data"]] == ["turn-2"]
            assert [t["id"] for t in p3["data"]] == ["turn-1"] and p3["nextCursor"] is None
            rev = await service.handle_thread_turns_list(
                {"threadId": tid, "sortDirection": "asc", "cursor": p2["backwardsCursor"], "limit": 2},
                rpc,
            )
            assert [t["id"] for t in rev["data"]] == ["turn-2", "turn-3"]

            full_page = await service.handle_thread_turns_list({"threadId": tid, "limit": 1, "itemsView": "full"}, rpc)
            not_loaded_page = await service.handle_thread_turns_list({"threadId": tid, "limit": 1, "itemsView": "notLoaded"}, rpc)
            assert not_loaded_page["data"][0]["items"] == []
            first_user, _, answer = full_page["data"][0]["items"]
            assert p1["data"][0]["items"] == [first_user, answer]
            assert answer["text"] == f"Answer 3 {big_blob}"
            assert len(json.dumps(p1)) < len(json.dumps(full_page))

            # Active turn appears as inProgress.
            service._active_turns[(tid, "turn-live")] = ActiveTurn(tid, "turn-live", asyncio.Event())
            try:
                live_head = await service.handle_thread_turns_list({"threadId": tid, "limit": 1}, rpc)
                assert live_head["data"][0]["id"] == "turn-live"
                assert live_head["data"][0]["status"] == "inProgress"
            finally:
                service._active_turns.pop((tid, "turn-live"), None)

            # 2. items/list: ThreadItemEntry wrapper, strict turnId filtering, item anchor, bidirectional cursors, payload bounds.
            turn2_items = await service.handle_thread_items_list({"threadId": tid, "turnId": "turn-2"}, rpc)
            assert [e["item"]["id"] for e in turn2_items["data"]] == ["usr-2", "tool-2", "ast-2"]
            assert all(e["turnId"] == "turn-2" and isinstance(e["startedAtMs"], int) for e in turn2_items["data"])

            anchored_asc = await service.handle_thread_items_list(
                {"threadId": tid, "turnId": "turn-2", "cursor": {"type": "item", "itemId": "usr-2"}},
                rpc,
            )
            assert [e["item"]["id"] for e in anchored_asc["data"]] == ["tool-2", "ast-2"]
            anchored_desc = await service.handle_thread_items_list(
                {"threadId": tid, "turnId": "turn-2", "sortDirection": "desc", "cursor": {"type": "item", "itemId": "ast-2"}},
                rpc,
            )
            assert [e["item"]["id"] for e in anchored_desc["data"]] == ["tool-2", "usr-2"]

            ip1 = await service.handle_thread_items_list({"threadId": tid, "limit": 2}, rpc)
            ip2 = await service.handle_thread_items_list({"threadId": tid, "limit": 2, "cursor": ip1["nextCursor"]}, rpc)
            assert [e["item"]["id"] for e in ip1["data"]] == ["usr-1", "tool-1"]
            assert [e["item"]["id"] for e in ip2["data"]] == ["ast-1", "usr-2"]
            all_items = await service.handle_thread_items_list({"threadId": tid, "limit": 200}, rpc)
            assert len(json.dumps(ip1)) < len(json.dumps(all_items))

            # segment_paging.rs:347–354 filters by verbatim turn ID. An unknown
            # turn matches nothing. Anchors must still belong to the given turn.
            missing = await service.handle_thread_items_list({"threadId": tid, "turnId": "missing-turn"}, rpc)
            assert missing == {"data": [], "nextCursor": None, "backwardsCursor": None}
            repo.append_transcript_message(other_tid, {
                "id": "other-user", "role": "user", "turn_id": "other-turn", "content": "Other thread",
            })
            for listing, cursor_tid, cursor in (
                (service.handle_thread_items_list, tid, "not-valid-base64"),
                (service.handle_thread_items_list, other_tid, ip1["nextCursor"]),
                (service.handle_thread_turns_list, tid, "tampered"),
                (service.handle_thread_turns_list, other_tid, p1["nextCursor"]),
            ):
                with pytest.raises(JsonRpcError) as exc:
                    await listing({"threadId": cursor_tid, "cursor": cursor}, rpc)
                assert exc.value.code == INVALID_REQUEST
                assert exc.value.message == f"invalid cursor: {cursor}"
            for bad_call in (
                service.handle_thread_items_list({"threadId": tid, "cursor": {"type": "item", "itemId": "usr-2"}}, rpc),
                service.handle_thread_items_list({"threadId": tid, "turnId": "turn-2", "cursor": {"type": "item", "itemId": "usr-1"}}, rpc),
            ):
                with pytest.raises(JsonRpcError) as exc:
                    await bad_call
                assert exc.value.code == INVALID_PARAMS
        finally:
            rt.close(release_lease=True)

    await scenario()


@pytest.mark.asyncio
async def test_app_server_archive_and_delete_stop_cross_connection_turns_and_block_late_tool_effects(monkeypatch, tmp_path) -> None:
    from pathlib import Path
    from unittest.mock import patch
    from backend.app_server.protocol import INTERNAL_ERROR, INVALID_PARAMS, JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
    from backend.tools.registry import ToolRegistry

    class _SideEffectTool(BaseTool):
        name = "write_effect"
        description = "Write a test marker file"
        permission = PermissionLevel.AUTO
        read_only = False

        def __init__(self, target: Path) -> None:
            self.target = target

        def get_schema(self) -> ToolSchema:
            return ToolSchema(
                name=self.name,
                description=self.description,
                parameters={"type": "object", "properties": {"text": {"type": "string"}}},
            )

        async def execute(self, args: dict, context: ToolExecutionContext | None = None) -> ToolResult:
            self.target.write_text(str(args.get("text") or "side-effect"), encoding="utf-8")
            return ToolResult(content="wrote", status="success")

    class _GatedToolLLM(LLMAdapter):
        def __init__(self, entered: asyncio.Event, gate: asyncio.Event, *, shield_gate: bool = False) -> None:
            self.entered = entered
            self.gate = gate
            self.shield_gate = shield_gate

        async def simple_chat(self, messages, **kwargs):
            raise AssertionError("Not expected")

        async def stream_chat(self, messages, tools=None, metadata=None):
            self.entered.set()
            if self.shield_gate:
                while not self.gate.is_set():
                    try:
                        await asyncio.shield(self.gate.wait())
                    except asyncio.CancelledError:
                        continue
            else:
                await self.gate.wait()
            yield StreamEvent(
                type=StreamEventType.TOOL_CALL,
                tool_call=ToolCallEvent(id="call-effect", name="write_effect", arguments={"text": "LEAKED"}),
            )
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Done", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE)

    async def scenario() -> None:
        rt = _isolated_app_runtime(monkeypatch, tmp_path)
        try:
            workspace = tmp_path / "ws"
            workspace.mkdir()
            repo = ConversationRepository(base_dir=tmp_path / "repos")
            effect_file = workspace / "side_effect.txt"
            cfg = AppConfig(llm=LLMSettings(api_key="", model="test-model"), agent=AgentSettings(code_mode_only=False, max_iterations=3))

            entered_archive = asyncio.Event()
            gate_archive = asyncio.Event()
            service_a = AppServerService(
                repository=repo,
                default_workspace=workspace,
                llm_factory=lambda _: _GatedToolLLM(entered_archive, gate_archive),
                drain_timeout=1.0,
            )
            service_b = AppServerService(
                repository=repo,
                default_workspace=workspace,
                llm_factory=lambda _: _GatedToolLLM(entered_archive, gate_archive),
                drain_timeout=1.0,
            )
            rpc_a = _RpcSessionRecorder()
            rpc_b = _RpcSessionRecorder()

            tid = (await service_a.handle_thread_start({"cwd": str(workspace), "permissionMode": "bypass"}, rpc_a))["thread"]["id"]
            tools = ToolRegistry()
            tools.register(_SideEffectTool(effect_file))

            with patch("backend.config.load_config", return_value=cfg), patch(
                "backend.services.tool_registry_factory.build_tool_registry", return_value=tools
            ):
                # 1. Start turn on connection A, archive from connection B before releasing gate.
                turn_res = await service_a.handle_turn_start({"threadId": tid, "input": [{"type": "text", "text": "Write"}]}, rpc_a)
                turn_id = turn_res["turn"]["id"]
                await asyncio.wait_for(entered_archive.wait(), timeout=2)
                await service_b.handle_thread_archive({"threadId": tid}, rpc_b)
                gate_archive.set()
                await asyncio.sleep(0)

                assert not effect_file.exists()
                assert repo.get_conversation(tid).archived is True
                completed_events = [n for n in rpc_a.events if n["method"] == "turn/completed" and n["params"]["turn"]["id"] == turn_id]
                assert completed_events and completed_events[-1]["params"]["turn"]["status"] == "interrupted"

                # Archived thread refuses new turn/start until unarchived.
                with pytest.raises(JsonRpcError) as archived_err:
                    await service_b.handle_turn_start({"threadId": tid, "input": [{"type": "text", "text": "Nope"}]}, rpc_b)
                assert archived_err.value.code == INVALID_PARAMS

                # 2. Unarchive, start another active turn, delete from second client.
                await service_b.handle_thread_unarchive({"threadId": tid}, rpc_b)
                entered_delete = asyncio.Event()
                gate_delete = asyncio.Event()
                service_a.llm_factory = lambda _: _GatedToolLLM(entered_delete, gate_delete)
                del_turn_res = await service_a.handle_turn_start({"threadId": tid, "input": [{"type": "text", "text": "Write 2"}]}, rpc_a)
                del_turn_id = del_turn_res["turn"]["id"]
                await asyncio.wait_for(entered_delete.wait(), timeout=2)
                await service_b.handle_thread_delete({"threadId": tid}, rpc_b)
                gate_delete.set()
                await asyncio.sleep(0)

                assert not effect_file.exists()
                assert repo.get_conversation(tid) is None
                del_completed = [n for n in rpc_a.events if n["method"] == "turn/completed" and n["params"]["turn"]["id"] == del_turn_id]
                assert del_completed and del_completed[-1]["params"]["turn"]["status"] == "interrupted"

                # 3. Un-cancellable active turn causes thread/archive & thread/delete to fail and preserve thread.
                tid_stuck = (await service_a.handle_thread_start({"cwd": str(workspace), "permissionMode": "bypass"}, rpc_a))["thread"]["id"]
                entered_stuck = asyncio.Event()
                gate_stuck = asyncio.Event()
                service_a.llm_factory = lambda _: _GatedToolLLM(entered_stuck, gate_stuck, shield_gate=True)
                fast_b = AppServerService(repository=repo, default_workspace=workspace, drain_timeout=0.05)
                stuck_res = await service_a.handle_turn_start({"threadId": tid_stuck, "input": [{"type": "text", "text": "Stuck"}]}, rpc_a)
                stuck_task = service_a._active_turns[(tid_stuck, stuck_res["turn"]["id"])].task
                await asyncio.wait_for(entered_stuck.wait(), timeout=2)
                with pytest.raises(JsonRpcError) as stuck_arch_err:
                    await fast_b.handle_thread_archive({"threadId": tid_stuck}, rpc_b)
                assert stuck_arch_err.value.code == INTERNAL_ERROR
                assert repo.get_conversation(tid_stuck).archived is False
                with pytest.raises(JsonRpcError) as stuck_del_err:
                    await fast_b.handle_thread_delete({"threadId": tid_stuck}, rpc_b)
                assert stuck_del_err.value.code == INTERNAL_ERROR
                assert repo.get_conversation(tid_stuck) is not None
                gate_stuck.set()
                await asyncio.wait_for(stuck_task, timeout=2)
        finally:
            rt.close(release_lease=True)

    await scenario()


@pytest.mark.asyncio
async def test_standalone_stdio_rpc_filesystem_contracts_end_to_end(tmp_path) -> None:
    import base64
    from contextlib import asynccontextmanager
    import hashlib
    import json
    import os
    from pathlib import Path
    import sys

    workspace = tmp_path / "stdio-fs-workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    home_dir = tmp_path / "stdio-home"
    home_dir.mkdir(parents=True, exist_ok=True)
    repo_root = Path(__file__).resolve().parents[3]

    @asynccontextmanager
    async def spawn_stdio():
        env = dict(os.environ)
        env["HOME"] = str(home_dir)
        env["PYTHONPATH"] = str(repo_root)
        proc = await asyncio.create_subprocess_exec(
            sys.executable,
            "-B",
            "-m",
            "backend.app_server",
            "--workspace",
            str(workspace),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=str(repo_root),
            env=env,
        )
        req_ids = iter(range(1, 10_000))

        async def call(method: str, params: dict) -> tuple[dict | None, dict | None]:
            rid = next(req_ids)
            assert proc.stdin is not None and proc.stdout is not None
            frame = json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}) + "\n"
            proc.stdin.write(frame.encode("utf-8"))
            await proc.stdin.drain()
            while True:
                line = await asyncio.wait_for(proc.stdout.readline(), timeout=10.0)
                if not line:
                    stderr_tail = ""
                    if proc.stderr is not None:
                        stderr_tail = (await proc.stderr.read()).decode("utf-8", errors="replace")
                    raise AssertionError(f"stdio app-server closed before replying to {method}: {stderr_tail}")
                msg = json.loads(line.decode("utf-8"))
                if msg.get("id") == rid:
                    return msg.get("result"), msg.get("error")

        try:
            init_res, init_err = await call("initialize", {"clientInfo": {"name": "batch37-test", "version": "1.0"}})
            assert init_err is None and isinstance(init_res, dict)
            ack_res, ack_err = await call("initialized", {})
            assert ack_err is None and ack_res == {}
            yield call
        finally:
            if proc.stdin is not None and not proc.stdin.is_closing():
                proc.stdin.close()
            try:
                rc = await asyncio.wait_for(proc.wait(), timeout=10.0)
            except asyncio.TimeoutError:
                proc.kill()
                rc = await proc.wait()
                raise AssertionError(f"stdio app-server did not exit on stdin EOF (killed, rc={rc})")
            stderr_bytes = await proc.stderr.read() if proc.stderr is not None else b""
            assert rc == 0, stderr_bytes.decode("utf-8", errors="replace")

    async def scenario() -> None:
        # 1. Symlink removal (file symlink, directory symlink, dangling symlink, intermediate dir symlink).
        target_file = workspace / "target.txt"
        target_file.write_bytes(b"KEEP_TARGET_BYTES")
        target_hash = hashlib.sha256(target_file.read_bytes()).hexdigest()

        target_tree = workspace / "target-tree"
        target_tree.mkdir()
        keep_tree_file = target_tree / "keep.txt"
        keep_tree_file.write_bytes(b"KEEP_TREE_BYTES")
        keep_tree_hash = hashlib.sha256(keep_tree_file.read_bytes()).hexdigest()

        file_link = workspace / "file-link"
        file_link.symlink_to(target_file)
        tree_link = workspace / "tree-link"
        tree_link.symlink_to(target_tree)
        dangling_force = workspace / "dangling-force"
        dangling_force.symlink_to(workspace / "missing-target-a")
        dangling_strict = workspace / "dangling-strict"
        dangling_strict.symlink_to(workspace / "missing-target-b")

        real_dir = workspace / "real-dir"
        real_dir.mkdir()
        leaf_in_real_dir = real_dir / "leaf.txt"
        leaf_in_real_dir.write_bytes(b"LEAF_BYTES")
        dir_link = workspace / "dir-link"
        dir_link.symlink_to(real_dir)
        normal_file = workspace / "normal.txt"
        normal_file.write_bytes(b"NORMAL_FILE")

        # 2. Safe file for strict Base64 and writeFile error invariants.
        safe_file = workspace / "safe.bin"
        safe_bytes = b"ORIGINAL_SAFE_CONTENT"
        safe_file.write_bytes(safe_bytes)
        safe_hash = hashlib.sha256(safe_bytes).hexdigest()

        # 3. Files for valid whitespace / Unicode trailing byte checks (with sibling files).
        spaced = workspace / "name-with-space "
        spaced_sibling = workspace / "name-with-space"
        spaced.write_bytes(b"SPACED_KEEP")
        spaced_sibling.write_bytes(b"SIBLING_KEEP")

        tabbed = workspace / "name-with-tab\t"
        tabbed_sibling = workspace / "name-with-tab"
        tabbed.write_bytes(b"TABBED_KEEP")
        tabbed_sibling.write_bytes(b"TABBED_SIBLING")

        uni_spaced = workspace / "中文 尾部 "
        uni_sibling = workspace / "中文 尾部"
        uni_spaced.write_bytes(b"UNI_SPACED_KEEP")
        uni_sibling.write_bytes(b"UNI_SIBLING_KEEP")

        # 4. Metadata fixtures & non-empty directory copies for remove default/recursive matrix.
        meta_dir = workspace / "meta-dir"
        meta_dir.mkdir()
        meta_target = workspace / "meta-target.txt"
        meta_target.write_bytes(b"META_TARGET")
        file_meta_link = workspace / "file-meta-link"
        file_meta_link.symlink_to(meta_target)
        dir_meta_link = workspace / "dir-meta-link"
        dir_meta_link.symlink_to(target_tree)
        dangling_meta_link = workspace / "dangling-meta-link"
        dangling_meta_link.symlink_to(workspace / "no-such-meta-target")

        chmod_target = workspace / "chmod-target.txt"
        chmod_target.write_bytes(b"CHMOD_INITIAL")

        tree_copies: dict[str, Path] = {}
        for label in ("default", "null", "true", "false"):
            root_d = workspace / f"nonempty-{label}"
            (root_d / "nested").mkdir(parents=True)
            (root_d / "nested" / "keep.txt").write_text(label, encoding="utf-8")
            tree_copies[label] = root_d

        existing_dir = workspace / "existing-dir"
        existing_dir.mkdir()
        mid_write_target = workspace / "mid-write-target.txt"
        mid_write_target.write_bytes(b"OLD")
        write_link = workspace / "write-link"
        write_link.symlink_to(mid_write_target)

        async with spawn_stdio() as call:
            # --- Symlink remove ---
            res, err = await call("fs/remove", {"path": str(file_link)})
            assert err is None and res == {}
            assert not os.path.lexists(file_link)
            assert target_file.exists() and hashlib.sha256(target_file.read_bytes()).hexdigest() == target_hash

            res, err = await call("fs/remove", {"path": str(tree_link), "recursive": True})
            assert err is None and res == {}
            assert not os.path.lexists(tree_link)
            assert keep_tree_file.exists() and hashlib.sha256(keep_tree_file.read_bytes()).hexdigest() == keep_tree_hash

            res, err = await call("fs/remove", {"path": str(dangling_force), "force": True})
            assert err is None and res == {}
            assert not os.path.lexists(dangling_force)

            res, err = await call("fs/remove", {"path": str(dangling_strict), "force": False})
            assert err is None and res == {}
            assert not os.path.lexists(dangling_strict)

            res, err = await call("fs/remove", {"path": str(dir_link / "leaf.txt")})
            assert err is None and res == {}
            assert not leaf_in_real_dir.exists() and os.path.lexists(dir_link)

            res, err = await call("fs/remove", {"path": str(normal_file)})
            assert err is None and res == {}
            assert not normal_file.exists()

            # --- Strict Base64 writeFile ---
            for bad_b64 in ("!!!!", "YQ==!!!!", "abc", "YQ==\n", "AB==", "AA==AA==", 1234, None, True, ["YQ=="]):
                res, err = await call("fs/writeFile", {"path": str(safe_file), "dataBase64": bad_b64})
                assert res is None and isinstance(err, dict), (bad_b64, res, err)
                assert hashlib.sha256(safe_file.read_bytes()).hexdigest() == safe_hash

            uncreated_b64_parent = workspace / "never-created-invalid-b64"
            res, err = await call("fs/writeFile", {"path": str(uncreated_b64_parent / "f.bin"), "dataBase64": "!!!!"})
            assert res is None and isinstance(err, dict)
            assert not os.path.lexists(uncreated_b64_parent)

            empty_bin = workspace / "empty.bin"
            res, err = await call("fs/writeFile", {"path": str(empty_bin), "dataBase64": ""})
            assert err is None and res == {}
            assert empty_bin.read_bytes() == b""

            all_bytes = bytes(range(256)) + "你好Codex-RPC🚀".encode("utf-8")
            all_bytes_file = workspace / "all-bytes.bin"
            res, err = await call(
                "fs/writeFile",
                {"path": str(all_bytes_file), "dataBase64": base64.b64encode(all_bytes).decode("ascii")},
            )
            assert err is None and res == {}
            read_res, read_err = await call("fs/readFile", {"path": str(all_bytes_file)})
            assert read_err is None and read_res is not None
            assert base64.b64decode(read_res["dataBase64"], validate=True) == all_bytes

            # --- writeFile does NOT auto-create missing parents ---
            missing_parent = workspace / "unrequested-parent"
            res, err = await call(
                "fs/writeFile",
                {"path": str(missing_parent / "file.txt"), "dataBase64": base64.b64encode(b"hi").decode("ascii")},
            )
            assert res is None and isinstance(err, dict)
            assert not os.path.lexists(missing_parent)

            # Parent is a regular file -> fails without mutating safe_file.
            res, err = await call(
                "fs/writeFile",
                {"path": str(safe_file / "child.txt"), "dataBase64": base64.b64encode(b"hi").decode("ascii")},
            )
            assert res is None and isinstance(err, dict)
            assert hashlib.sha256(safe_file.read_bytes()).hexdigest() == safe_hash

            # Explicit createDirectory + writeFile + intermediate dir symlink + file symlink write succeed.
            explicit_parent = workspace / "created-parent"
            res, err = await call("fs/createDirectory", {"path": str(explicit_parent), "recursive": False})
            assert err is None and res == {}
            res, err = await call(
                "fs/writeFile",
                {"path": str(explicit_parent / "nested.txt"), "dataBase64": base64.b64encode(b"CREATED_OK").decode("ascii")},
            )
            assert err is None and res == {}
            assert (explicit_parent / "nested.txt").read_bytes() == b"CREATED_OK"

            res, err = await call(
                "fs/writeFile",
                {"path": str(dir_link / "written-via-dirlink.txt"), "dataBase64": base64.b64encode(b"VIA_DIR_LINK").decode("ascii")},
            )
            assert err is None and (real_dir / "written-via-dirlink.txt").read_bytes() == b"VIA_DIR_LINK"

            res, err = await call(
                "fs/writeFile",
                {"path": str(write_link), "dataBase64": base64.b64encode(b"VIA_FILE_LINK").decode("ascii")},
            )
            assert err is None and mid_write_target.read_bytes() == b"VIA_FILE_LINK"

            # --- createDirectory option semantics ---
            res, err = await call("fs/createDirectory", {"path": str(workspace / "deep-default/a/b")})
            assert err is None and (workspace / "deep-default/a/b").is_dir()

            res, err = await call("fs/createDirectory", {"path": str(workspace / "deep-null/a/b"), "recursive": None})
            assert err is None and (workspace / "deep-null/a/b").is_dir()

            res, err = await call("fs/createDirectory", {"path": str(workspace / "deep-true/a/b"), "recursive": True})
            assert err is None and (workspace / "deep-true/a/b").is_dir()

            res, err = await call("fs/createDirectory", {"path": str(workspace / "deep-false/a/b"), "recursive": False})
            assert res is None and isinstance(err, dict)
            assert not os.path.lexists(workspace / "deep-false")

            for ok_params in ({}, {"recursive": None}, {"recursive": True}):
                res, err = await call("fs/createDirectory", {"path": str(existing_dir), **ok_params})
                assert err is None and res == {}

            res, err = await call("fs/createDirectory", {"path": str(existing_dir), "recursive": False})
            assert res is None and isinstance(err, dict)

            res, err = await call("fs/createDirectory", {"path": str(existing_dir / "new-child"), "recursive": False})
            assert err is None and (existing_dir / "new-child").is_dir()

            for rec in (True, False):
                res, err = await call("fs/createDirectory", {"path": str(safe_file), "recursive": rec})
                assert res is None and isinstance(err, dict)
                assert hashlib.sha256(safe_file.read_bytes()).hexdigest() == safe_hash

            res, err = await call("fs/createDirectory", {"path": str(existing_dir / "bad-bool"), "recursive": "true"})
            assert res is None and isinstance(err, dict)

            # --- remove defaults (force=True, recursive=True, null == default) ---
            missing_p = str(workspace / "does-not-exist-anyway")
            for force_params in ({}, {"force": None}, {"force": True}):
                res, err = await call("fs/remove", {"path": missing_p, **force_params})
                assert err is None and res == {}

            res, err = await call("fs/remove", {"path": missing_p, "force": False})
            assert res is None and isinstance(err, dict)

            for label, rm_params in (
                ("default", {}),
                ("null", {"recursive": None}),
                ("true", {"recursive": True}),
            ):
                res, err = await call("fs/remove", {"path": str(tree_copies[label]), **rm_params})
                assert err is None and res == {}
                assert not os.path.lexists(tree_copies[label])

            res, err = await call("fs/remove", {"path": str(tree_copies["false"]), "recursive": False})
            assert res is None and isinstance(err, dict)
            assert (tree_copies["false"] / "nested" / "keep.txt").read_text(encoding="utf-8") == "false"

            res, err = await call("fs/remove", {"path": str(tree_copies["false"]), "recursive": "false"})
            assert res is None and isinstance(err, dict)

            # --- getMetadata contract (isSymlink + birthtime createdAtMs invariant across chmod) ---
            m_file, err = await call("fs/getMetadata", {"path": str(meta_target)})
            assert err is None and m_file is not None
            assert m_file["isFile"] is True and m_file["isDirectory"] is False and m_file["isSymlink"] is False

            m_dir, err = await call("fs/getMetadata", {"path": str(meta_dir)})
            assert err is None and m_dir is not None
            assert m_dir["isDirectory"] is True and m_dir["isFile"] is False and m_dir["isSymlink"] is False

            m_flink, err = await call("fs/getMetadata", {"path": str(file_meta_link)})
            assert err is None and m_flink is not None
            assert m_flink["isSymlink"] is True and m_flink["isFile"] is True and m_flink["isDirectory"] is False

            m_dlink, err = await call("fs/getMetadata", {"path": str(dir_meta_link)})
            assert err is None and m_dlink is not None
            assert m_dlink["isSymlink"] is True and m_dlink["isDirectory"] is True and m_dlink["isFile"] is False

            m_bad, err = await call("fs/getMetadata", {"path": str(dangling_meta_link)})
            assert m_bad is None and isinstance(err, dict)

            initial_meta, err = await call("fs/getMetadata", {"path": str(chmod_target)})
            assert err is None and initial_meta is not None
            await asyncio.sleep(0.05)
            os.chmod(chmod_target, 0o640)
            after_chmod_meta, err = await call("fs/getMetadata", {"path": str(chmod_target)})
            assert err is None and after_chmod_meta is not None
            assert after_chmod_meta["createdAtMs"] == initial_meta["createdAtMs"]
            assert after_chmod_meta["modifiedAtMs"] == initial_meta["modifiedAtMs"]
            assert after_chmod_meta["isSymlink"] is False

            await asyncio.sleep(0.05)
            _, w_err = await call(
                "fs/writeFile",
                {"path": str(chmod_target), "dataBase64": base64.b64encode(b"CHMOD_WRITTEN").decode("ascii")},
            )
            assert w_err is None
            after_write_meta, err = await call("fs/getMetadata", {"path": str(chmod_target)})
            assert err is None and after_write_meta is not None
            assert after_write_meta["createdAtMs"] == initial_meta["createdAtMs"]
            assert after_write_meta["modifiedAtMs"] > initial_meta["modifiedAtMs"]

            # --- Path whitespace & Unicode trailing-byte preservation ---
            for path_obj, sibling_obj, expected_bytes, updated_bytes in (
                (spaced, spaced_sibling, b"SPACED_KEEP", b"SPACED_UPDATED"),
                (tabbed, tabbed_sibling, b"TABBED_KEEP", b"TABBED_UPDATED"),
                (uni_spaced, uni_sibling, b"UNI_SPACED_KEEP", b"UNI_UPDATED"),
            ):
                sibling_before = sibling_obj.read_bytes()
                r_res, r_err = await call("fs/readFile", {"path": str(path_obj)})
                assert r_err is None and r_res is not None
                assert base64.b64decode(r_res["dataBase64"], validate=True) == expected_bytes

                rel_name = path_obj.name
                m_res, m_err = await call("fs/getMetadata", {"path": rel_name})
                assert m_err is None and m_res is not None and m_res["isFile"] is True

                w_res, w_err = await call(
                    "fs/writeFile",
                    {"path": str(path_obj), "dataBase64": base64.b64encode(updated_bytes).decode("ascii")},
                )
                assert w_err is None and w_res == {}
                assert path_obj.read_bytes() == updated_bytes
                assert sibling_obj.read_bytes() == sibling_before

                rm_res, rm_err = await call("fs/remove", {"path": str(path_obj)})
                assert rm_err is None and rm_res == {}
                assert not os.path.lexists(path_obj)
                assert sibling_obj.read_bytes() == sibling_before

            for bad_path in ("", None, 123, str(workspace / "bad\x00path")):
                res, err = await call("fs/getMetadata", {"path": bad_path})
                assert res is None and isinstance(err, dict)

        # Cold second stdio PID reads persisted filesystem & metadata state consistently.
        async with spawn_stdio() as cold_call:
            cold_meta, err = await call_pair(cold_call, "fs/getMetadata", {"path": str(chmod_target)})
            assert err is None and cold_meta is not None
            assert cold_meta["createdAtMs"] == initial_meta["createdAtMs"]
            assert cold_meta["modifiedAtMs"] == after_write_meta["modifiedAtMs"]

            for removed_path in (file_link, tree_link, spaced, tabbed, uni_spaced):
                _, err = await cold_call("fs/remove", {"path": str(removed_path), "force": False})
                assert isinstance(err, dict)

            for kept_obj, kept_bytes in (
                (target_file, b"KEEP_TARGET_BYTES"),
                (keep_tree_file, b"KEEP_TREE_BYTES"),
                (spaced_sibling, b"SIBLING_KEEP"),
                (tabbed_sibling, b"TABBED_SIBLING"),
                (uni_sibling, b"UNI_SIBLING_KEEP"),
            ):
                r_res, r_err = await cold_call("fs/readFile", {"path": str(kept_obj)})
                assert r_err is None and r_res is not None
                assert base64.b64decode(r_res["dataBase64"], validate=True) == kept_bytes

    async def call_pair(cold_call, method: str, params: dict) -> tuple[dict | None, dict | None]:
        return await cold_call(method, params)

    await scenario()


@pytest.mark.asyncio
async def test_app_server_fs_platform_metadata_and_windows_reparse_boundaries(tmp_path, monkeypatch) -> None:
    import os
    import shutil
    import stat
    from types import SimpleNamespace
    from backend.app_server import service as app_server_service
    from backend.app_server.service import AppServerService

    async def scenario() -> None:
        workspace = tmp_path / "platform-ws"
        workspace.mkdir()
        target = workspace / "posix-no-birthtime.txt"
        target.write_text("linux-like", encoding="utf-8")

        service = AppServerService(default_workspace=workspace)
        session = _RpcSessionRecorder()

        # Simulate Linux stat output where st_birthtime / st_birthtime_ns are absent:
        # createdAtMs MUST be 0 rather than leaking st_ctime_ns.
        linux_like_stat = SimpleNamespace(
            st_mode=stat.S_IFREG | 0o644,
            st_mtime_ns=1_700_000_000_123_000_000,
            st_ctime_ns=1_800_000_000_999_000_000,
        )
        posix_fake_os = SimpleNamespace(
            name="posix",
            path=os.path,
            fspath=os.fspath,
            lstat=lambda _p: linux_like_stat,
            stat=os.stat,
            rmdir=os.rmdir,
        )
        monkeypatch.setattr(app_server_service, "os", posix_fake_os)
        meta = await service.handle_fs_get_metadata({"path": str(target)}, session)
        assert meta == {
            "isDirectory": False,
            "isFile": True,
            "isSymlink": False,
            "createdAtMs": 0,
            "modifiedAtMs": 1_700_000_000_123,
        }

        # Simulate Windows directory symlink (0xA0000003) and junction (0xA000000C):
        # fs/remove with recursive=True must unlink the reparse point via remove_file
        # and NEVER recurse into shutil.rmtree / os.rmdir.
        for reparse_tag in (0xA0000003, 0xA000000C):
            nt_dir_link = SimpleNamespace(
                st_mode=stat.S_IFDIR | 0o777,
                st_reparse_tag=reparse_tag,
                st_ctime_ns=1_700_000_000_456_000_000,
                st_mtime_ns=1_700_000_000_456_000_000,
            )
            nt_target_dir = SimpleNamespace(
                st_mode=stat.S_IFDIR | 0o777,
                st_reparse_tag=0,
                st_ctime_ns=1_700_000_000_456_000_000,
                st_mtime_ns=1_700_000_000_789_000_000,
            )
            removed_paths: list[str] = []
            nt_fake_os = SimpleNamespace(
                name="nt",
                path=os.path,
                fspath=os.fspath,
                lstat=lambda _p, _st=nt_dir_link: _st,
                stat=lambda _p, _st=nt_target_dir: _st,
                rmdir=lambda p: (_ for _ in ()).throw(AssertionError(f"rmdir must not run on reparse point {p}")),
            )
            monkeypatch.setattr(app_server_service, "os", nt_fake_os)
            monkeypatch.setattr(
                app_server_service.shutil,
                "rmtree",
                lambda p: (_ for _ in ()).throw(AssertionError(f"rmtree must not run on reparse point {p}")),
            )
            monkeypatch.setattr(app_server_service, "remove_file", lambda p: removed_paths.append(os.fspath(p)))

            nt_meta = await service.handle_fs_get_metadata({"path": str(workspace / "win-link")}, session)
            assert nt_meta == {
                "isDirectory": True,
                "isFile": False,
                "isSymlink": True,
                "createdAtMs": 1_700_000_000_456,
                "modifiedAtMs": 1_700_000_000_789,
            }

            rm_res = await service.handle_fs_remove(
                {"path": str(workspace / "win-link"), "recursive": True},
                session,
            )
            assert rm_res == {}
            assert len(removed_paths) == 1

    await scenario()


@pytest.mark.asyncio
async def test_app_server_plugin_uninstall_uses_real_service_isolates_same_name_and_maps_errors(
    tmp_path,
    monkeypatch,
) -> None:
    import json
    from pathlib import Path
    from types import SimpleNamespace
    from typing import Any

    import backend.commands.plugins as plugin_commands
    import backend.config as config
    import backend.config_helpers as config_helpers
    import backend.hooks.runtime as hooks_runtime
    import backend.services.plugin_settings_service as plugin_settings_service
    from backend.app_server import service as app_server_service_mod
    from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.config_requirements import ConfigRequirements
    from backend.plugins.layout import plugin_install_root
    from backend.plugins.manager import MarketplaceRegistry
    from backend.plugins.policy import ManagedPluginPolicy
    from backend.plugins.store import PluginStore

    state_root = tmp_path / "state"
    state_root.mkdir(parents=True)
    settings_file = state_root / "settings.json"
    settings_file.write_text(json.dumps({"features": {"plugins": True}}), encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    monkeypatch.delenv("MINICODE_PLUGINS_DIR", raising=False)
    monkeypatch.setattr(config, "STATE_ROOT", state_root)
    monkeypatch.setattr(config, "SETTINGS_FILE", settings_file)
    monkeypatch.setattr(config_helpers, "STATE_ROOT", state_root)
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", settings_file)
    monkeypatch.setattr(plugin_commands, "STATE_ROOT", state_root)
    monkeypatch.setattr(plugin_settings_service, "SETTINGS_FILE", settings_file)
    monkeypatch.setattr(
        plugin_settings_service,
        "_load_settings_json",
        lambda: json.loads(settings_file.read_text(encoding="utf-8")),
    )

    requirements = ConfigRequirements()
    stack = SimpleNamespace(
        requirements=requirements,
        fingerprint="r53-plugin-test",
        managed_policy_errors=(),
        effective_config=lambda **_kwargs: json.loads(settings_file.read_text(encoding="utf-8")),
        get_layers=lambda: (),
        layers=(),
    )
    stack_factory = lambda **_kwargs: stack
    policy = ManagedPluginPolicy(
        enabled_plugins={},
        strict_known_marketplaces=None,
        blocked_marketplaces=(),
        marketplace_requirements={},
    )
    monkeypatch.setattr(config, "load_config_layer_stack", stack_factory)
    monkeypatch.setattr(app_server_service_mod, "load_config_layer_stack", stack_factory)
    monkeypatch.setattr(plugin_settings_service, "_plugin_policy_from_stack", lambda *_args: policy)

    for suffix, marker in (("a", "R53_MARKER_A"), ("b", "R53_MARKER_B")):
        market_dir = tmp_path / f"market-{suffix}"
        (market_dir / ".minicode-plugin").mkdir(parents=True)
        (market_dir / ".minicode-plugin/marketplace.json").write_text(
            json.dumps({
                "name": f"r53-{suffix}",
                "plugins": [{"name": "r53-shared", "source": {"source": "local", "path": "./r53-shared"}}],
            }),
            encoding="utf-8",
        )
        plugin_src = market_dir / "r53-shared"
        (plugin_src / ".minicode-plugin").mkdir(parents=True)
        (plugin_src / ".minicode-plugin/plugin.json").write_text(
            json.dumps({
                "name": "r53-shared",
                "version": "1.0.0",
                "description": f"Owned fixture {suffix}",
                "skills": "./skills",
            }),
            encoding="utf-8",
        )
        skill_dir = plugin_src / "skills/probe"
        skill_dir.mkdir(parents=True)
        (skill_dir / "SKILL.md").write_text(
            f"---\nname: r53-probe\ndescription: probe {suffix}\n---\n{marker}\n",
            encoding="utf-8",
        )
        MarketplaceRegistry(config_stack=stack, workspace_root=workspace, include_bundled=False).add_source(
            str(market_dir),
            policy=policy,
        )

    hook_gate = {"blocked": False, "calls": []}

    async def stub_config_change_hook(*, source: str, file_path: str = ""):
        hook_gate["calls"].append((source, file_path))
        if hook_gate["blocked"]:
            return SimpleNamespace(blocked=True, message="ConfigChange vetoed uninstall")
        return None

    monkeypatch.setattr(hooks_runtime, "run_config_change_hook", stub_config_change_hook)

    async def scenario() -> None:
        plugin_changed_calls = 0

        async def on_plugin_changed() -> dict[str, Any]:
            nonlocal plugin_changed_calls
            plugin_changed_calls += 1
            return {"ok": True, "refreshed": ["bootstrap.skills", "bootstrap.mcp"]}

        service = AppServerService(default_workspace=workspace, on_plugin_changed=on_plugin_changed)
        session = _RpcSessionRecorder()

        await service.handle_plugin_install({"marketplace": "r53-a", "pluginName": "r53-shared"}, session)
        await service.handle_plugin_install({"marketplace": "r53-b", "pluginName": "r53-shared"}, session)

        installed_before = {p["id"]: p for p in (await service.handle_plugin_installed({}, session))["plugins"]}
        assert set(installed_before) == {"r53-shared@r53-a", "r53-shared@r53-b"}
        path_a = Path(installed_before["r53-shared@r53-a"]["path"])
        path_b = Path(installed_before["r53-shared@r53-b"]["path"])
        assert path_a != path_b and path_a.is_dir() and path_b.is_dir()
        settings_before = settings_file.read_text(encoding="utf-8")

        # Missing pluginId -> INVALID_PARAMS (-32602).
        with pytest.raises(JsonRpcError) as missing_exc:
            await service.handle_plugin_uninstall({}, session)
        assert missing_exc.value.code == INVALID_PARAMS

        # Unknown pluginId -> INVALID_PARAMS (-32602), never INTERNAL_ERROR (-32603) TypeError.
        with pytest.raises(JsonRpcError) as unknown_exc:
            await service.handle_plugin_uninstall({"pluginId": "missing@r53-a"}, session)
        assert unknown_exc.value.code == INVALID_PARAMS
        assert settings_file.read_text(encoding="utf-8") == settings_before
        assert path_a.is_dir() and path_b.is_dir()

        # Ambiguous bare short name -> INVALID_REQUEST (-32600), no side effects.
        with pytest.raises(JsonRpcError) as ambig_exc:
            await service.handle_plugin_uninstall({"pluginId": "r53-shared"}, session)
        assert ambig_exc.value.code == INVALID_REQUEST
        assert path_a.is_dir() and path_b.is_dir()

        # ConfigChange hook veto -> INVALID_REQUEST (-32600), no files or settings modified.
        hook_gate["blocked"] = True
        with pytest.raises(JsonRpcError) as veto_exc:
            await service.handle_plugin_uninstall({"pluginId": "r53-shared@r53-a"}, session)
        assert veto_exc.value.code == INVALID_REQUEST
        assert settings_file.read_text(encoding="utf-8") == settings_before
        assert path_a.is_dir() and path_b.is_dir()
        assert plugin_changed_calls == 0

        # Allow ConfigChange hook -> real uninstall removes A only and fires callback once.
        hook_gate["blocked"] = False
        res = await service.handle_plugin_uninstall({"pluginId": "r53-shared@r53-a"}, session)
        assert plugin_changed_calls == 1
        assert res["removed"]["id"] == "r53-shared@r53-a"
        assert res["runtime_refresh"]["ok"] is True
        assert not path_a.exists()
        assert not (plugin_install_root() / "r53-shared-r53-a").exists()
        assert [p.plugin_id for p in PluginStore().list()] == ["r53-shared@r53-b"]
        assert path_b.is_dir()
        assert "R53_MARKER_B" in (path_b / "skills/probe/SKILL.md").read_text(encoding="utf-8")

        saved_plugins = json.loads(settings_file.read_text(encoding="utf-8")).get("plugins", {})
        assert "r53-shared@r53-a" not in saved_plugins
        assert "r53-shared@r53-b" in saved_plugins

        same_installed = [p["id"] for p in (await service.handle_plugin_installed({}, session))["plugins"]]
        assert same_installed == ["r53-shared@r53-b"]
        with pytest.raises(JsonRpcError) as read_a_exc:
            await service.handle_plugin_read({"pluginId": "r53-shared@r53-a"}, session)
        assert read_a_exc.value.code == INVALID_PARAMS
        read_b = await service.handle_plugin_read({"pluginId": "r53-shared@r53-b"}, session)
        assert read_b["plugin"]["id"] == "r53-shared@r53-b"

        cold_service = AppServerService(default_workspace=workspace)
        assert [p["id"] for p in (await cold_service.handle_plugin_installed({}, session))["plugins"]] == ["r53-shared@r53-b"]
        with pytest.raises(JsonRpcError):
            await cold_service.handle_plugin_read({"pluginId": "r53-shared@r53-a"}, session)
        assert (await cold_service.handle_plugin_read({"pluginId": "r53-shared@r53-b"}, session))["plugin"]["id"] == "r53-shared@r53-b"

    await scenario()


@pytest.mark.asyncio
async def test_app_server_mcp_status_list_uses_real_mcp_manager_inventory_reload_and_error_distinction(
    tmp_path,
    monkeypatch,
) -> None:
    import base64
    import json
    import sys
    from types import SimpleNamespace

    import backend.config as config
    from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.config_requirements import ConfigRequirements
    from backend.feature_flags import FeatureFlags
    from backend.mcp.manager import MCPServerManager

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    mcp_json_path = data_dir / ".mcp.json"

    peer_script = tmp_path / "mcp_peer.py"
    peer_script.write_text(
        '''import base64, json, os, signal, sys

owner = os.environ["PEER_OWNER"]
rev = os.environ["PEER_REV"]
mode = os.environ["PEER_MODE"]
uri = f"res://{owner}/item"

def handle_signal(_sig, _frame):
    raise SystemExit(0)

signal.signal(signal.SIGTERM, handle_signal)
signal.signal(signal.SIGINT, handle_signal)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    ident = msg.get("id")
    method = msg.get("method")
    if ident is None:
        continue
    if method == "initialize":
        result = {
            "protocolVersion": msg["params"]["protocolVersion"],
            "capabilities": {"tools": {}, "resources": {"subscribe": False, "listChanged": False}},
            "serverInfo": {"name": f"peer-{owner}", "version": rev},
        }
    elif method == "tools/list":
        result = {
            "tools": [
                {
                    "name": f"echo_{owner}_{rev}",
                    "description": f"Tool {owner} {rev}",
                    "inputSchema": {"type": "object", "properties": {}},
                }
            ]
        }
    elif method == "resources/list":
        if mode == "with_resource":
            result = {
                "resources": [
                    {
                        "uri": uri,
                        "name": f"item-{rev}",
                        "description": f"desc-{rev}",
                        "mimeType": "text/plain",
                    }
                ]
            }
        elif mode == "empty_resources":
            result = {"resources": []}
        else:
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": ident, "error": {"code": -32000, "message": "R53 resource inventory broken"}}) + "\\n")
            sys.stdout.flush()
            continue
    elif method == "resources/templates/list":
        if mode == "with_resource":
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": ident, "error": {"code": -32601, "message": "Method not found"}}) + "\\n")
            sys.stdout.flush()
            continue
        result = {"resourceTemplates": []}
    elif method == "resources/read":
        req_uri = (msg.get("params") or {}).get("uri")
        result = {
            "contents": [
                {"uri": req_uri, "mimeType": "text/plain", "text": f"HELLO_{owner}_{rev}"},
                {"uri": req_uri, "mimeType": "application/octet-stream", "blob": base64.b64encode(b"\\x01\\x02").decode("ascii")},
            ]
        }
    elif method == "ping":
        result = {}
    else:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": ident, "error": {"code": -32601, "message": f"Unsupported {method}"}}) + "\\n")
        sys.stdout.flush()
        continue
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": ident, "result": result}) + "\\n")
    sys.stdout.flush()
''',
        encoding="utf-8",
    )

    requirements = ConfigRequirements()
    empty_stack = SimpleNamespace(
        requirements=requirements,
        fingerprint="r53-mcp-empty",
        managed_policy_errors=(),
        effective_config=lambda **_kwargs: {},
        policy_config=lambda: {},
        get_layers=lambda: (),
        layers=(),
    )
    monkeypatch.setattr(config, "load_config_layer_stack", lambda **_kwargs: empty_stack)

    def write_mcp_config(servers: dict[str, dict[str, str]]) -> None:
        payload = {
            "servers": {
                name: {
                    "transport": "stdio",
                    "command": sys.executable,
                    "args": [str(peer_script)],
                    "env": {
                        "PEER_OWNER": name,
                        "PEER_REV": cfg["rev"],
                        "PEER_MODE": cfg["mode"],
                    },
                    "auto_start": True,
                }
                for name, cfg in servers.items()
            }
        }
        mcp_json_path.write_text(json.dumps(payload), encoding="utf-8")

    async def scenario() -> None:
        manager = MCPServerManager(
            config_path=mcp_json_path,
            workspace_root=workspace,
            managed_settings_dir=tmp_path / "managed",
            requirements_path=tmp_path / "requirements.toml",
            feature_flags=FeatureFlags({
                "mcp_roots": True,
                "mcp_elicitation": False,
                "mcp_streamable_http_transport": True,
                "mcp_websocket_transport": False,
                "mcp_tool_list_changed": False,
            }),
            optional_startup_grace_ms=0,
        )
        service = AppServerService(mcp_manager=manager, default_workspace=workspace)
        session = _RpcSessionRecorder()

        try:
            # 1. No configured servers -> empty data list, never a fake placeholder.
            await manager.start_all()
            initial = await service.handle_mcp_status_list({}, session)
            assert initial == {"data": [], "nextCursor": None}

            # 2. Configure and load srv-a (with resource) and srv-b (empty inventory).
            write_mcp_config({
                "srv-a": {"rev": "v1", "mode": "with_resource"},
                "srv-b": {"rev": "v1", "mode": "empty_resources"},
            })
            await manager.reload_config()

            full_list = await service.handle_mcp_status_list({}, session)
            assert full_list["nextCursor"] is None
            assert [item["name"] for item in full_list["data"]] == ["srv-a", "srv-b"]

            by_name = {item["name"]: item for item in full_list["data"]}
            srv_a = by_name["srv-a"]
            srv_b = by_name["srv-b"]

            assert srv_a["runtimeStatus"] == "connected"
            assert srv_a["serverInfo"] == {"name": "peer-srv-a", "version": "v1"}
            assert isinstance(srv_a["serverCapabilities"], dict) and "tools" in srv_a["serverCapabilities"]
            assert "echo_srv-a_v1" in srv_a["tools"]
            assert srv_a["toolsError"] is None
            assert srv_a["resources"] == [{
                "uri": "res://srv-a/item",
                "name": "item-v1",
                "description": "desc-v1",
                "mimeType": "text/plain",
            }]
            assert "resourcesError" not in srv_a
            assert srv_a["resourceTemplates"] == []
            assert "resourceTemplatesError" not in srv_a

            assert srv_b["runtimeStatus"] == "connected"
            assert srv_b["serverInfo"] == {"name": "peer-srv-b", "version": "v1"}
            assert "echo_srv-b_v1" in srv_b["tools"]
            assert srv_b["resources"] == []
            assert "resourcesError" not in srv_b

            read_a = await service.handle_mcp_resource_read({"server": "srv-a", "uri": "res://srv-a/item"}, session)
            assert read_a["contents"][0]["text"] == "HELLO_srv-a_v1"
            assert base64.b64decode(read_a["contents"][1]["blob"]) == b"\x01\x02"

            # 3. Filtering by serverName, toolsAndAuthOnly detail, and pagination.
            filtered = await service.handle_mcp_status_list({"serverName": "srv-a"}, session)
            assert [item["name"] for item in filtered["data"]] == ["srv-a"]

            tools_only = await service.handle_mcp_status_list({"detail": "toolsAndAuthOnly", "serverName": "srv-a"}, session)
            assert tools_only["data"][0]["resources"] == []
            assert "echo_srv-a_v1" in tools_only["data"][0]["tools"]

            page1 = await service.handle_mcp_status_list({"limit": 1}, session)
            assert [item["name"] for item in page1["data"]] == ["srv-a"]
            assert page1["nextCursor"] == "1"
            page2 = await service.handle_mcp_status_list({"limit": 1, "cursor": page1["nextCursor"]}, session)
            assert [item["name"] for item in page2["data"]] == ["srv-b"]
            assert page2["nextCursor"] is None

            # codex-rs mcp_processor.rs:560-564 returns INVALID_REQUEST for out-of-bounds cursor.
            with pytest.raises(JsonRpcError) as bad_cursor:
                await service.handle_mcp_status_list({"cursor": "99"}, session)
            assert bad_cursor.value.code == INVALID_REQUEST
            assert bad_cursor.value.message == "cursor 99 exceeds total MCP servers 2"

            # 4. Writing v2 config without calling reload must NOT pretend runtime switched.
            write_mcp_config({
                "srv-a": {"rev": "v2", "mode": "with_resource"},
                "srv-b": {"rev": "v1", "mode": "empty_resources"},
            })
            before_reload = {
                item["name"]: item for item in (await service.handle_mcp_status_list({}, session))["data"]
            }
            assert before_reload["srv-a"]["serverInfo"]["version"] == "v1"
            assert "echo_srv-a_v1" in before_reload["srv-a"]["tools"]

            # 5. Calling config/mcpServer/reload applies v2 to srv-a while keeping srv-b at v1.
            assert await service.handle_mcp_reload({}, session) == {}
            after_reload = {
                item["name"]: item for item in (await service.handle_mcp_status_list({}, session))["data"]
            }
            assert after_reload["srv-a"]["serverInfo"]["version"] == "v2"
            assert "echo_srv-a_v2" in after_reload["srv-a"]["tools"]
            assert after_reload["srv-a"]["resources"][0]["name"] == "item-v2"
            assert after_reload["srv-b"]["serverInfo"]["version"] == "v1"

            # 6. Add srv-err whose resources/list fails -> resources stays empty without non-protocol error keys.
            write_mcp_config({
                "srv-a": {"rev": "v2", "mode": "with_resource"},
                "srv-b": {"rev": "v1", "mode": "empty_resources"},
                "srv-err": {"rev": "v1", "mode": "error_resources"},
            })
            assert await service.handle_mcp_reload({}, session) == {}
            with_err = {
                item["name"]: item for item in (await service.handle_mcp_status_list({}, session))["data"]
            }
            assert set(with_err) == {"srv-a", "srv-b", "srv-err"}
            assert with_err["srv-b"]["resources"] == []
            assert "resourcesError" not in with_err["srv-b"]
            assert with_err["srv-err"]["runtimeStatus"] == "connected"
            assert with_err["srv-err"]["resources"] == []
            assert "resourcesError" not in with_err["srv-err"]
        finally:
            await manager.stop_all()

    await scenario()


@pytest.mark.asyncio
async def test_thread_loaded_list_pagination_limit_cursor_and_unsubscribe(tmp_path: Path, monkeypatch) -> None:
    from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env

    _isolate_settings_env(monkeypatch, tmp_path).write_text('{"thread_unload_delay_secs": 0}')
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repo = ConversationRepository(base_dir=tmp_path / "repos")
    service = AppServerService(repository=repo, default_workspace=workspace)
    rpc = _RpcSessionRecorder()

    async def scenario() -> None:
        assert await service.handle_thread_loaded_list({}, rpc) == {"data": [], "nextCursor": None}
        assert await service.handle_thread_loaded_list({"limit": 1}, rpc) == {"data": [], "nextCursor": None}

        started: list[str] = []
        for idx in range(3):
            res = await service.handle_thread_start({"cwd": str(workspace), "title": f"loaded-{idx}"}, rpc)
            started.append(res["thread"]["id"])
        expected = sorted(started)

        full = await service.handle_thread_loaded_list({}, rpc)
        assert full == {"data": expected, "nextCursor": None}

        p1 = await service.handle_thread_loaded_list({"limit": 1}, rpc)
        assert p1 == {"data": [expected[0]], "nextCursor": expected[0]}
        p2 = await service.handle_thread_loaded_list({"limit": 1, "cursor": p1["nextCursor"]}, rpc)
        assert p2 == {"data": [expected[1]], "nextCursor": expected[1]}
        p3 = await service.handle_thread_loaded_list({"limit": 1, "cursor": p2["nextCursor"]}, rpc)
        assert p3 == {"data": [expected[2]], "nextCursor": None}

        two = await service.handle_thread_loaded_list({"limit": 2}, rpc)
        assert two == {"data": expected[:2], "nextCursor": expected[1]}
        rem = await service.handle_thread_loaded_list({"limit": 2, "cursor": two["nextCursor"]}, rpc)
        assert rem == {"data": [expected[2]], "nextCursor": None}

        after_last = await service.handle_thread_loaded_list({"limit": 1, "cursor": expected[2]}, rpc)
        assert after_last == {"data": [], "nextCursor": None}

        with pytest.raises(JsonRpcError) as bad_cursor:
            await service.handle_thread_loaded_list({"cursor": "missing-thread", "limit": 1}, rpc)
        assert bad_cursor.value.code == INVALID_REQUEST
        assert bad_cursor.value.message == "invalid cursor: missing-thread"

        # thread_processor.rs:3090–3107 accepts zero as a one-row page.
        assert await service.handle_thread_loaded_list({"limit": 0}, rpc) == p1
        with pytest.raises(JsonRpcError) as bad_limit:
            await service.handle_thread_loaded_list({"limit": -1}, rpc)
        assert bad_limit.value.code == INVALID_REQUEST

        assert await service.handle_thread_unsubscribe({"threadId": expected[1]}, rpc) == {"status": "unsubscribed"}
        assert await service.handle_thread_loaded_list({"limit": 1, "cursor": expected[0]}, rpc) == p2
        await asyncio.wait_for(service._idle_unloads[expected[1]], 3)
        after_unsub = await service.handle_thread_loaded_list({"limit": 1, "cursor": expected[0]}, rpc)
        assert after_unsub == {"data": [expected[2]], "nextCursor": None}

        assert await service.handle_thread_loaded_list({"cursor": expected[1], "limit": 1}, rpc) == after_unsub
        with pytest.raises(JsonRpcError) as unsub_cursor:
            await service.handle_thread_loaded_list({"cursor": expected[1] + "!", "limit": 1}, rpc)
        assert unsub_cursor.value.code == INVALID_REQUEST
        await service.shutdown()

    await scenario()


@pytest.mark.asyncio
async def test_plugin_list_respects_cwds_aggregation_order_empty_and_same_name_paths(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json
    from backend.app_server.protocol import INVALID_PARAMS, JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository

    state_dir = tmp_path / "state"
    home_dir = tmp_path / "home"
    state_dir.mkdir()
    home_dir.mkdir()
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state_dir))
    monkeypatch.setenv("HOME", str(home_dir))

    def make_repo(folder_name: str, market_name: str) -> Path:
        root = tmp_path / folder_name
        (root / ".git").mkdir(parents=True)
        manifest = root / ".minicode-plugin" / "marketplace.json"
        manifest.parent.mkdir()
        manifest.write_text(json.dumps({"name": market_name, "plugins": []}), encoding="utf-8")
        return root

    ws_a = make_repo("ws-a", "audit-market-a")
    ws_b = make_repo("ws-b", "audit-market-b")
    ws_c = make_repo("ws-c", "audit-market-a")
    sub_a = ws_a / "nested" / "pkg"
    sub_a.mkdir(parents=True)

    repo = ConversationRepository(base_dir=tmp_path / "repos")
    service = AppServerService(repository=repo, default_workspace=ws_a)
    rpc = _RpcSessionRecorder()

    def owned(res: dict) -> list[str]:
        return sorted(
            item["name"]
            for item in res["marketplaces"]
            if item.get("name", "").startswith("audit-market-")
        )

    async def scenario() -> None:
        omitted = await service.handle_plugin_list({}, rpc)
        assert owned(omitted) == []

        empty = await service.handle_plugin_list({"cwds": []}, rpc)
        assert owned(empty) == []

        only_a = await service.handle_plugin_list({"cwds": [str(ws_a)]}, rpc)
        only_b = await service.handle_plugin_list({"cwds": [str(ws_b)]}, rpc)
        assert owned(only_a) == ["audit-market-a"]
        assert owned(only_b) == ["audit-market-b"]

        ab = await service.handle_plugin_list({"cwds": [str(ws_a), str(ws_b)]}, rpc)
        ba = await service.handle_plugin_list({"cwds": [str(ws_b), str(ws_a)]}, rpc)
        assert owned(ab) == ["audit-market-a", "audit-market-b"]
        assert owned(ba) == ["audit-market-a", "audit-market-b"]
        assert len(ab["marketplaces"]) == len(ba["marketplaces"])

        same_name_diff_paths = await service.handle_plugin_list({"cwds": [str(ws_a), str(ws_c)]}, rpc)
        matched_paths = {
            Path(item["materialized_path"]).resolve()
            for item in same_name_diff_paths["marketplaces"]
            if item.get("name") == "audit-market-a"
        }
        assert matched_paths == {ws_a.resolve(), ws_c.resolve()}

        dedup_sub = await service.handle_plugin_list({"cwds": [str(ws_a), str(sub_a)]}, rpc)
        assert [item["name"] for item in dedup_sub["marketplaces"]].count("audit-market-a") == 1

        with pytest.raises(JsonRpcError) as bad_type:
            await service.handle_plugin_list({"cwds": str(ws_a)}, rpc)  # type: ignore[dict-item]
        assert bad_type.value.code == INVALID_PARAMS

        with pytest.raises(JsonRpcError) as blank_entry:
            await service.handle_plugin_list({"cwds": ["   "]}, rpc)
        assert blank_entry.value.code == INVALID_PARAMS

    await scenario()


async def _open_app_server_rpc(service):
    import json
    from backend.app_server.protocol import JsonRpcSession

    class _InMemoryTransport:
        def __init__(self) -> None:
            self.inbound: asyncio.Queue[str | None] = asyncio.Queue()
            self.outbound: asyncio.Queue[dict] = asyncio.Queue()
            self.notifications: list[dict] = []

        async def read_message(self) -> str | None:
            return await self.inbound.get()

        async def write_message(self, text: str) -> None:
            msg = json.loads(text)
            if "method" in msg and "id" not in msg:
                self.notifications.append(msg)
            else:
                await self.outbound.put(msg)

        async def close(self) -> None:
            await self.inbound.put(None)

    transport = _InMemoryTransport()
    session = JsonRpcSession(transport)
    service.bind(session)
    serve_task = asyncio.create_task(session.serve_forever())
    rid = 0

    async def call(method: str, params: dict | None = None) -> dict:
        nonlocal rid
        rid += 1
        req_id = rid
        await transport.inbound.put(
            json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}})
        )
        while True:
            msg = await asyncio.wait_for(transport.outbound.get(), 10)
            if msg.get("id") == req_id:
                return msg

    init_resp = await call("initialize", {"clientInfo": {"name": "pytest-rpc", "version": "1"}})
    assert "result" in init_resp
    inited_resp = await call("initialized", {})
    assert inited_resp.get("result") == {}
    return transport, session, serve_task, call


@pytest.mark.asyncio
async def test_app_server_model_list_catalog_provider_hidden_and_pagination(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json
    import backend.config as config
    import backend.config_helpers as config_helpers
    import backend.llm.model_runtime as model_runtime_mod
    from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository

    state_dir = tmp_path / "state"
    home_dir = tmp_path / "home"
    workspace = tmp_path / "ws"
    state_dir.mkdir()
    home_dir.mkdir()
    workspace.mkdir()
    (workspace / ".git").mkdir()

    settings_file = state_dir / "settings.json"
    models_file = state_dir / "models.json"
    settings_file.write_text(
        json.dumps(
            {
                "features": {"plugins": False, "hooks": False, "memories": False},
                "llm": {
                    "provider": "custom",
                    "custom": {
                        "base_url": "http://127.0.0.1:9/v1",
                        "model": "audit-c1",
                        "available_models": ["audit-c1", "audit-c2", "audit-c3"],
                        "wire_api": "chat",
                        "proxy_mode": "direct",
                    },
                    "openai": {
                        "base_url": "http://127.0.0.1:9/v1",
                        "model": "audit-o1",
                        "available_models": ["audit-o1", "audit-o2"],
                        "wire_api": "responses",
                        "proxy_mode": "direct",
                    },
                },
            }
        ),
        encoding="utf-8",
    )
    models_file.write_text(
        json.dumps(
            {
                "providers": {
                    "custom": {
                        "model_overrides": {
                            "audit-c2": {"description": "Second custom model"},
                            "audit-c3": {"hidden": True, "description": "Hidden custom model"},
                        }
                    }
                }
            }
        ),
        encoding="utf-8",
    )

    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state_dir))
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(state_dir))
    monkeypatch.setenv("HOME", str(home_dir))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "managed"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "absent-requirements.toml"))
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(tmp_path / "absent-system.toml"))
    monkeypatch.setattr(config, "SETTINGS_FILE", settings_file)
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", settings_file)
    monkeypatch.setattr(model_runtime_mod, "_DEFAULT_MODELS_CONFIG_FILE", models_file)

    async def scenario() -> None:
        repo = ConversationRepository(base_dir=tmp_path / "repos")
        service = AppServerService(repository=repo, default_workspace=workspace)
        transport, _session, serve_task, call = await _open_app_server_rpc(service)
        try:
            default_res = (await call("model/list", {}))["result"]
            assert [item["id"] for item in default_res["data"]] == ["audit-c1", "audit-c2", "audit-c3"]
            assert default_res["nextCursor"] is None
            assert sum(1 for item in default_res["data"] if item["isDefault"]) == 1
            for item in default_res["data"]:
                assert {
                    "id",
                    "model",
                    "provider",
                    "displayName",
                    "description",
                    "hidden",
                    "isDefault",
                    "supportedReasoningEfforts",
                    "defaultReasoningEffort",
                    "inputModalities",
                } <= set(item)
            assert default_res["data"][0]["isDefault"] is True

            page1 = (await call("model/list", {"limit": 1}))["result"]
            assert [item["id"] for item in page1["data"]] == ["audit-c1"]
            assert page1["data"][0]["isDefault"] is True
            assert page1["nextCursor"] == "1"

            page2 = (await call("model/list", {"limit": 1, "cursor": page1["nextCursor"]}))["result"]
            assert [item["id"] for item in page2["data"]] == ["audit-c2"]
            assert page2["data"][0]["isDefault"] is False
            assert page2["nextCursor"] == "2"

            page3 = (await call("model/list", {"limit": 1, "cursor": page2["nextCursor"]}))["result"]
            assert [item["id"] for item in page3["data"]] == ["audit-c3"]
            assert page3["data"][0]["isDefault"] is False
            assert page3["nextCursor"] is None

            after_end = (await call("model/list", {"limit": 1, "cursor": "3"}))["result"]
            assert after_end == {"data": [], "nextCursor": None}

            custom_filtered = (await call("model/list", {"modelProvider": "custom"}))["result"]
            assert [item["id"] for item in custom_filtered["data"]] == ["audit-c1", "audit-c2"]
            assert custom_filtered["data"][1]["description"] == "Second custom model"
            assert custom_filtered["data"][1]["hidden"] is False

            custom_with_hidden = (await call("model/list", {"modelProvider": "custom", "includeHidden": True}))["result"]
            assert [item["id"] for item in custom_with_hidden["data"]] == ["audit-c1", "audit-c2", "audit-c3"]
            assert custom_with_hidden["data"][2]["hidden"] is True
            assert custom_with_hidden["data"][2]["description"] == "Hidden custom model"

            openai_res = (await call("model/list", {"modelProvider": "openai"}))["result"]
            assert [item["id"] for item in openai_res["data"]] == ["audit-o1", "audit-o2"]
            assert all(item["provider"] == "openai" for item in openai_res["data"])
            assert sum(1 for item in openai_res["data"] if item["isDefault"]) == 1
            assert openai_res["data"][0]["isDefault"] is True

            bad_provider = await call("model/list", {"modelProvider": "does-not-exist"})
            assert bad_provider["error"]["code"] == INVALID_PARAMS

            # codex-rs catalog_processor.rs:335-348: invalid/oob cursor -> INVALID_REQUEST; limit=0 -> 1.
            bad_cursor = await call("model/list", {"cursor": "invalid", "limit": 1})
            assert bad_cursor["error"]["code"] == INVALID_REQUEST
            assert bad_cursor["error"]["message"] == "invalid cursor: invalid"

            oob_cursor = await call("model/list", {"cursor": "99", "limit": 1})
            assert oob_cursor["error"]["code"] == INVALID_REQUEST
            assert oob_cursor["error"]["message"] == "cursor 99 exceeds total models 3"

            clamped_limit = await call("model/list", {"limit": 0})
            assert [item["id"] for item in clamped_limit["result"]["data"]] == ["audit-c1"]
            assert clamped_limit["result"]["nextCursor"] == "1"

            bad_limit = await call("model/list", {"limit": -1})
            assert bad_limit["error"]["code"] == INVALID_PARAMS
        finally:
            await transport.inbound.put(None)
            await asyncio.wait_for(serve_task, 10)
            await service.shutdown()

    await scenario()


@pytest.mark.asyncio
async def test_app_server_skills_list_multi_cwd_order_and_error_isolation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json
    import backend.config as config
    import backend.config_helpers as config_helpers
    from backend.app_server.protocol import INVALID_PARAMS
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository

    state_dir = tmp_path / "state"
    home_dir = tmp_path / "home"
    state_dir.mkdir()
    home_dir.mkdir()
    settings_file = state_dir / "settings.json"
    settings_file.write_text(
        json.dumps({"features": {"plugins": False, "hooks": False, "memories": False}}),
        encoding="utf-8",
    )

    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state_dir))
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(state_dir))
    monkeypatch.setenv("HOME", str(home_dir))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "managed"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "absent-requirements.toml"))
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(tmp_path / "absent-system.toml"))
    monkeypatch.setattr(config, "SETTINGS_FILE", settings_file)
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", settings_file)

    def _make_project(folder: str, skill_name: str) -> Path:
        root = tmp_path / folder
        (root / ".git").mkdir(parents=True)
        skill = root / ".agents" / "skills" / skill_name / "SKILL.md"
        skill.parent.mkdir(parents=True)
        skill.write_text(
            f"---\nname: {skill_name}\ndescription: Owned {skill_name}.\n---\nBody\n",
            encoding="utf-8",
        )
        return root

    ws_a = _make_project("project-a", "audit-skill-a")
    ws_b = _make_project("project-b", "audit-skill-b")
    missing_ws = tmp_path / "missing-ws"
    broken_ws = tmp_path / "broken-ws"
    (broken_ws / ".git").mkdir(parents=True)
    (broken_ws / ".minicode").mkdir()
    (broken_ws / ".minicode" / "config.toml").write_text("broken = [unterminated\n", encoding="utf-8")
    monkeypatch.setattr(
        "backend.workspace.trust.is_workspace_trusted",
        lambda path: Path(path).resolve() == broken_ws.resolve(),
    )

    def _owned_names(entry: dict) -> list[str]:
        return [s["name"] for s in entry["skills"] if s["name"].startswith("audit-skill-")]

    async def scenario() -> None:
        repo = ConversationRepository(base_dir=tmp_path / "repos")
        service = AppServerService(repository=repo, default_workspace=ws_a)
        transport, _session, serve_task, call = await _open_app_server_rpc(service)
        try:
            only_a = (await call("skills/list", {"cwds": [str(ws_a)]}))["result"]["data"]
            assert len(only_a) == 1
            assert only_a[0]["cwd"] == str(ws_a)
            assert _owned_names(only_a[0]) == ["audit-skill-a"]

            only_b = (await call("skills/list", {"cwds": [str(ws_b)]}))["result"]["data"]
            assert len(only_b) == 1
            assert only_b[0]["cwd"] == str(ws_b)
            assert _owned_names(only_b[0]) == ["audit-skill-b"]

            both_ab = (await call("skills/list", {"cwds": [str(ws_a), str(ws_b)]}))["result"]["data"]
            assert [entry["cwd"] for entry in both_ab] == [str(ws_a), str(ws_b)]
            assert _owned_names(both_ab[0]) == ["audit-skill-a"]
            assert _owned_names(both_ab[1]) == ["audit-skill-b"]

            both_ba = (await call("skills/list", {"cwds": [str(ws_b), str(ws_a)], "forceReload": True}))["result"]["data"]
            assert [entry["cwd"] for entry in both_ba] == [str(ws_b), str(ws_a)]
            assert _owned_names(both_ba[0]) == ["audit-skill-b"]
            assert _owned_names(both_ba[1]) == ["audit-skill-a"]

            omitted = (await call("skills/list", {}))["result"]["data"]
            assert [entry["cwd"] for entry in omitted] == [str(ws_a.resolve())]
            assert _owned_names(omitted[0]) == ["audit-skill-a"]

            empty = (await call("skills/list", {"cwds": []}))["result"]["data"]
            assert [entry["cwd"] for entry in empty] == [str(ws_a.resolve())]
            assert _owned_names(empty[0]) == ["audit-skill-a"]

            mixed = (
                await call("skills/list", {"cwds": [str(missing_ws), str(ws_a), str(broken_ws), str(ws_b)]})
            )["result"]["data"]
            assert [entry["cwd"] for entry in mixed] == [str(missing_ws), str(ws_a), str(broken_ws), str(ws_b)]
            assert mixed[0]["skills"] == [] and len(mixed[0]["errors"]) == 1
            assert _owned_names(mixed[1]) == ["audit-skill-a"] and mixed[1]["errors"] == []
            assert mixed[2]["skills"] == [] and len(mixed[2]["errors"]) == 1
            assert _owned_names(mixed[3]) == ["audit-skill-b"] and mixed[3]["errors"] == []

            bad_type = await call("skills/list", {"cwds": str(ws_a)})
            assert bad_type["error"]["code"] == INVALID_PARAMS

            blank_entry = await call("skills/list", {"cwds": ["   "]})
            assert blank_entry["error"]["code"] == INVALID_PARAMS
        finally:
            await transport.inbound.put(None)
            await asyncio.wait_for(serve_task, 10)
            await service.shutdown()

    await scenario()


@pytest.mark.asyncio
async def test_app_server_skills_extra_roots_contract_and_discovery(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json
    import backend.config as config
    import backend.config_helpers as config_helpers
    from backend.app_server.protocol import INVALID_PARAMS
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.skills.runtime_roots import RuntimeSkillRoots

    # This contract counts notifications from extraRoots/set. Native watchers
    # can also report the fixture's earlier file creation asynchronously;
    # their real filesystem notification chain is covered in test_runtime_skill_roots.
    monkeypatch.setattr(RuntimeSkillRoots, "_rebuild_observer", lambda self, **kwargs: None)

    state_dir = tmp_path / "state"
    home_dir = tmp_path / "home"
    ws_a = tmp_path / "ws-a"
    extra_dir = tmp_path / "extra-roots"
    state_dir.mkdir()
    home_dir.mkdir()
    (ws_a / ".git").mkdir(parents=True)
    extra_skill = extra_dir / "audit-extra-skill" / "SKILL.md"
    extra_skill.parent.mkdir(parents=True)
    extra_skill.write_text("---\nname: audit-extra-skill\ndescription: Extra root skill.\n---\nBody\n", encoding="utf-8")

    settings_file = state_dir / "settings.json"
    settings_file.write_text(
        json.dumps({"features": {"plugins": False, "hooks": False, "memories": False}}),
        encoding="utf-8",
    )

    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state_dir))
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(state_dir))
    monkeypatch.setenv("HOME", str(home_dir))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "managed"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "absent-requirements.toml"))
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(tmp_path / "absent-system.toml"))
    monkeypatch.setattr(config, "SETTINGS_FILE", settings_file)
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", settings_file)

    async def scenario() -> None:
        repo = ConversationRepository(base_dir=tmp_path / "repos")
        service = AppServerService(repository=repo, default_workspace=ws_a)
        transport, _session, serve_task, call = await _open_app_server_rpc(service)
        try:
            initial = (await call("skills/list", {"cwds": [str(ws_a)]}))["result"]["data"]
            assert all(s["name"] != "audit-extra-skill" for s in initial[0]["skills"])

            set_std = await call("skills/extraRoots/set", {"extraRoots": [str(extra_dir)]})
            assert set_std["result"] == {}
            assert len(transport.notifications) == 1
            assert transport.notifications[0]["method"] == "skills/changed"

            after_std = (await call("skills/list", {"cwds": [str(ws_a)], "forceReload": True}))["result"]["data"]
            assert any(s["name"] == "audit-extra-skill" for s in after_std[0]["skills"])

            for invalid_params in (
                {"extraRoots": ["relative/extra"]},
                {"extraRoots": str(extra_dir)},
                {},
                {"extraRoots": [str(extra_dir)], "roots": []},
            ):
                err = await call("skills/extraRoots/set", invalid_params)
                assert err["error"]["code"] == INVALID_PARAMS

            still_present = (await call("skills/list", {"cwds": [str(ws_a)], "forceReload": True}))["result"]["data"]
            assert any(s["name"] == "audit-extra-skill" for s in still_present[0]["skills"])

            set_alias = await call("skills/extraRoots/set", {"roots": [str(extra_dir)]})
            assert set_alias["result"] == {}
            assert len(transport.notifications) == 2

            after_alias = (await call("skills/list", {"cwds": [str(ws_a)], "forceReload": True}))["result"]["data"]
            assert any(s["name"] == "audit-extra-skill" for s in after_alias[0]["skills"])

            cleared = await call("skills/extraRoots/set", {"extraRoots": []})
            assert cleared["result"] == {}
            assert len(transport.notifications) == 3

            after_clear = (await call("skills/list", {"cwds": [str(ws_a)], "forceReload": True}))["result"]["data"]
            assert all(s["name"] != "audit-extra-skill" for s in after_clear[0]["skills"])
        finally:
            await transport.inbound.put(None)
            await asyncio.wait_for(serve_task, 10)
            await service.shutdown()
        assert service.runtime_skill_roots is not None and service.runtime_skill_roots._closed is True

    await scenario()


@pytest.mark.asyncio
async def test_app_server_empty_and_partial_failed_or_interrupted_turns_persist_status_and_error_across_cold_read(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    import json
    from unittest.mock import patch
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType

    class _TurnScenarioLLM(LLMAdapter):
        def __init__(self) -> None:
            self._settings = LLMSettings(api_key="test", provider="custom", model="mock-model")
            self.mode = "ok"
            self.stream_started = asyncio.Event()
            self.release_cancel = asyncio.Event()

        def model_id(self) -> str:
            return "mock-model"

        async def simple_chat(self, messages) -> str:
            return "OK"

        async def stream_chat(self, messages, tools=None, metadata=None):
            if self.mode == "partial_fail":
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="OWNED_PARTIAL_FAIL")
                yield StreamEvent(
                    type=StreamEventType.ERROR,
                    content="HTTP 400: OWNED_PROVIDER_TERMINAL_FAILURE",
                    raw={"codexErrorInfo": "badRequest", "additionalDetails": {"status": 400}},
                )
                return
            if self.mode == "empty_cancel":
                self.stream_started.set()
                await self.release_cancel.wait()
                yield StreamEvent(type=StreamEventType.DONE)
                return
            if self.mode == "partial_cancel":
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="OWNED_PARTIAL_CANCEL")
                self.stream_started.set()
                await self.release_cancel.wait()
                yield StreamEvent(type=StreamEventType.DONE)
                return
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="OWNED_OK_RESPONSE")
            yield StreamEvent(type=StreamEventType.DONE)

    async def _wait_for_turn(service: AppServerService, thread_id: str, turn_id: str) -> None:
        active = service._active_turns.get((thread_id, turn_id))
        if active is not None:
            await asyncio.wait_for(active.task, 5)

    async def _read_turn_across_endpoints(service: AppServerService, thread_id: str, turn_id: str, rpc: _RpcSessionRecorder):
        read_res = await service.handle_thread_read({"threadId": thread_id, "includeTurns": True}, rpc)
        resume_res = await service.handle_thread_resume({"threadId": thread_id}, rpc)
        listed_res = await service.handle_thread_turns_list({"threadId": thread_id, "limit": 20, "itemsView": "full"}, rpc)
        read_turn = next(t for t in read_res["thread"]["turns"] if t["id"] == turn_id)
        resume_turn = next(t for t in resume_res["thread"]["turns"] if t["id"] == turn_id)
        listed_turn = next(t for t in listed_res["data"] if t["id"] == turn_id)
        return read_turn, resume_turn, listed_turn

    async def scenario() -> None:
        rt = _isolated_app_runtime(monkeypatch, tmp_path)
        try:
            workspace = tmp_path / "ws"
            workspace.mkdir()
            repo = ConversationRepository(base_dir=tmp_path / "repos")
            llm = _TurnScenarioLLM()

            service = AppServerService(repository=repo, default_workspace=workspace, llm_factory=lambda _: llm)
            rpc = _RpcSessionRecorder()
            thread_a = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
            thread_b = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
            rpc.events.clear()

            # 1. Empty failed turn before first model byte (prep/session failure after user prompt append).
            def failing_create_session(*_args, **_kwargs):
                raise RuntimeError("Pre-model preparation failure")

            with patch("backend.sdk.create_session", side_effect=failing_create_session), patch(
                "backend.config.load_config",
                return_value=AppConfig(llm=LLMSettings(api_key="test", provider="custom", model="mock-model")),
            ):
                started_empty_fail = await service.handle_turn_start(
                    {"threadId": thread_a, "input": [{"type": "text", "text": "Prompt before prep failure"}]},
                    rpc,
                )
                empty_fail_tid = started_empty_fail["turn"]["id"]
                await _wait_for_turn(service, thread_a, empty_fail_tid)

            empty_fail_live = [
                e["params"]["turn"]
                for e in rpc.events
                if e["method"] == "turn/completed" and e["params"]["turn"]["id"] == empty_fail_tid
            ]
            assert len(empty_fail_live) == 1
            assert empty_fail_live[0]["status"] == "failed"
            live_empty_fail_error = empty_fail_live[0]["error"]
            assert live_empty_fail_error and live_empty_fail_error["message"]

            for view in await _read_turn_across_endpoints(service, thread_a, empty_fail_tid, rpc):
                assert view["status"] == "failed"
                assert view["error"] == live_empty_fail_error
                assert [item["type"] for item in view["items"]] == ["userMessage"]
                assert all(item["type"] != "agentMessage" for item in view["items"])

            # 2. Empty interrupted/cancelled turn (before any assistant text/tool/thinking).
            llm.mode = "empty_cancel"
            llm.stream_started.clear()
            llm.release_cancel.clear()
            rpc.events.clear()
            with patch(
                "backend.config.load_config",
                return_value=AppConfig(llm=LLMSettings(api_key="test", provider="custom", model="mock-model")),
            ):
                started_empty_cancel = await service.handle_turn_start(
                    {"threadId": thread_a, "input": [{"type": "text", "text": "Prompt before empty cancel"}]},
                    rpc,
                )
                empty_cancel_tid = started_empty_cancel["turn"]["id"]
                await asyncio.wait_for(llm.stream_started.wait(), 5)
                await service.handle_turn_interrupt({"threadId": thread_a, "turnId": empty_cancel_tid}, rpc)
                llm.release_cancel.set()
                await _wait_for_turn(service, thread_a, empty_cancel_tid)

            empty_cancel_live = [
                e["params"]["turn"]
                for e in rpc.events
                if e["method"] == "turn/completed" and e["params"]["turn"]["id"] == empty_cancel_tid
            ]
            assert len(empty_cancel_live) == 1
            assert empty_cancel_live[0]["status"] == "interrupted"
            assert empty_cancel_live[0].get("error") is None

            for view in await _read_turn_across_endpoints(service, thread_a, empty_cancel_tid, rpc):
                assert view["status"] == "interrupted"
                assert view["error"] is None
                assert [item["type"] for item in view["items"]] == ["userMessage"]
                assert all(item["type"] != "agentMessage" for item in view["items"])

            # 3. Partial text followed by structured provider error.
            llm.mode = "partial_fail"
            rpc.events.clear()
            with patch(
                "backend.config.load_config",
                return_value=AppConfig(llm=LLMSettings(api_key="test", provider="custom", model="mock-model")),
            ):
                started_partial_fail = await service.handle_turn_start(
                    {"threadId": thread_a, "input": [{"type": "text", "text": "Prompt partial then fail"}]},
                    rpc,
                )
                partial_fail_tid = started_partial_fail["turn"]["id"]
                await _wait_for_turn(service, thread_a, partial_fail_tid)

            partial_fail_live = [
                e["params"]["turn"]
                for e in rpc.events
                if e["method"] == "turn/completed" and e["params"]["turn"]["id"] == partial_fail_tid
            ]
            assert len(partial_fail_live) == 1
            assert partial_fail_live[0]["status"] == "failed"
            live_partial_fail_error = partial_fail_live[0]["error"]
            assert "OWNED_PROVIDER_TERMINAL_FAILURE" in live_partial_fail_error["message"]

            for view in await _read_turn_across_endpoints(service, thread_a, partial_fail_tid, rpc):
                assert view["status"] == "failed"
                assert view["error"] == live_partial_fail_error
                agent_items = [item for item in view["items"] if item["type"] == "agentMessage"]
                assert len(agent_items) == 1 and agent_items[0]["text"] == "OWNED_PARTIAL_FAIL"

            # 4. Partial cancel & normal completed controls on thread A, plus isolation on thread B.
            llm.mode = "partial_cancel"
            llm.stream_started.clear()
            llm.release_cancel.clear()
            with patch(
                "backend.config.load_config",
                return_value=AppConfig(llm=LLMSettings(api_key="test", provider="custom", model="mock-model")),
            ):
                started_partial_cancel = await service.handle_turn_start(
                    {"threadId": thread_a, "input": [{"type": "text", "text": "Prompt partial cancel"}]},
                    rpc,
                )
                partial_cancel_tid = started_partial_cancel["turn"]["id"]
                await asyncio.wait_for(llm.stream_started.wait(), 5)
                await service.handle_turn_interrupt({"threadId": thread_a, "turnId": partial_cancel_tid}, rpc)
                llm.release_cancel.set()
                await _wait_for_turn(service, thread_a, partial_cancel_tid)

            llm.mode = "ok"
            with patch(
                "backend.config.load_config",
                return_value=AppConfig(llm=LLMSettings(api_key="test", provider="custom", model="mock-model")),
            ):
                ok_a = (await service.handle_turn_start(
                    {"threadId": thread_a, "input": [{"type": "text", "text": "Prompt success A"}]},
                    rpc,
                ))["turn"]["id"]
                await _wait_for_turn(service, thread_a, ok_a)
                ok_b = (await service.handle_turn_start(
                    {"threadId": thread_b, "input": [{"type": "text", "text": "Prompt success B"}]},
                    rpc,
                ))["turn"]["id"]
                await _wait_for_turn(service, thread_b, ok_b)

            await service.shutdown()

            # 5. Cold restart with a fresh ConversationRepository and AppServerService.
            cold_repo = ConversationRepository(base_dir=tmp_path / "repos")
            cold_service = AppServerService(repository=cold_repo, default_workspace=workspace, llm_factory=lambda _: llm)
            cold_rpc = _RpcSessionRecorder()
            try:
                for view in await _read_turn_across_endpoints(cold_service, thread_a, empty_fail_tid, cold_rpc):
                    assert view["status"] == "failed"
                    assert view["error"] == live_empty_fail_error
                    assert [item["type"] for item in view["items"]] == ["userMessage"]
                for view in await _read_turn_across_endpoints(cold_service, thread_a, empty_cancel_tid, cold_rpc):
                    assert view["status"] == "interrupted"
                    assert view["error"] is None
                    assert [item["type"] for item in view["items"]] == ["userMessage"]
                for view in await _read_turn_across_endpoints(cold_service, thread_a, partial_fail_tid, cold_rpc):
                    assert view["status"] == "failed"
                    assert view["error"] == live_partial_fail_error
                    assert any(item["type"] == "agentMessage" and item["text"] == "OWNED_PARTIAL_FAIL" for item in view["items"])
                for view in await _read_turn_across_endpoints(cold_service, thread_a, partial_cancel_tid, cold_rpc):
                    assert view["status"] == "interrupted"
                    assert view["error"] is None
                    assert any(item["type"] == "agentMessage" and item["text"] == "OWNED_PARTIAL_CANCEL" for item in view["items"])
                for view in await _read_turn_across_endpoints(cold_service, thread_a, ok_a, cold_rpc):
                    assert view["status"] == "completed" and view["error"] is None
                    assert any(item["type"] == "agentMessage" and item["text"] == "OWNED_OK_RESPONSE" for item in view["items"])
                for view in await _read_turn_across_endpoints(cold_service, thread_b, ok_b, cold_rpc):
                    assert view["status"] == "completed" and view["error"] is None
            finally:
                await cold_service.shutdown()
        finally:
            rt.close(release_lease=True)

    await scenario()
