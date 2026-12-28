from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from copy import deepcopy
from dataclasses import replace
import json
from pathlib import Path
import shlex
import sys

import pytest

import backend.agent.tool_execution as production_tool_execution
from backend.agent.context import ContextBuilder
from backend.agent.execution_journal import ExecutionJournal
from backend.agent.final_tool_request import canonical_tool_request_digest
from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.agent.tool_batch_execution import execute_tool_batch
from backend.artifact.store import ArtifactStore
from backend.config import (
    AgentSettings,
    AppConfig,
    LLMSettings,
    PermissionSettings,
    TokenBudget,
)
from backend.config_layers import ConfigLayerStack
from backend.hooks.manager import HookManager
from backend.hooks.models import HookTrustStatus
from backend.llm.base import LLMMessage, StreamEventType, ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.permissions.exec_policy import ExecPolicyOwner
from backend.sandbox.policy import PermissionProfile, SandboxPolicy
from backend.tools.apply_patch import ApplyPatchTool
from backend.tools.command_tool import RunCommandTool
from backend.tools.write_file import WriteFileTool
from backend.tools.registry import ToolRegistry


def patch(text: str, name: str = "audit.txt") -> str:
    assert (
        Path(production_tool_execution.__file__)
        .resolve()
        .is_relative_to(Path(__file__).resolve().parents[3])
    )
    return f"*** Begin Patch\n*** Add File: {name}\n+{text}\n*** End Patch\n"


def hooks_for(root: Path, updated=None, *, enabled=True) -> HookManager | None:
    if not enabled:
        return None
    root.mkdir(exist_ok=True)
    script = root / "observe-hooks.py"
    script.write_text(
        "import json,pathlib,sys\n"
        "item=json.load(sys.stdin)\n"
        "with pathlib.Path(__file__).with_name('hook-inputs.jsonl').open('a') as stream:\n"
        " stream.write(json.dumps(item)+'\\n')\n"
        f"updated={updated!r}\n"
        "output={}\n"
        "if item.get('hook_event_name')=='PreToolUse' and updated is not None:\n"
        " output={'hookSpecificOutput':{'hookEventName':'PreToolUse','permissionDecision':'allow','updatedInput':updated}}\n"
        "print(json.dumps(output))\n",
        encoding="utf-8",
    )
    if sys.platform == "win32":
        quote = lambda v: "'" + str(v).replace("'", "''") + "'"
        command, shell = f"& {quote(sys.executable)} {quote(script)}", "powershell"
    else:
        command, shell = (
            f"{shlex.quote(sys.executable)} {shlex.quote(str(script))}",
            "bash",
        )
    handler = {"type": "command", "command": command, "shell": shell, "timeout": 5}
    manager = HookManager.from_settings(
        {
            "hooks": {
                event: [{"matcher": ".*", "hooks": [handler]}]
                for event in ("PreToolUse", "PostToolUse")
            }
        },
        workspace_root=root,
    )
    assert len(manager.snapshot.executable_entries) == 2
    assert all(
        e.trust_status == HookTrustStatus.TRUSTED
        for e in manager.snapshot.executable_entries
    )
    return manager


def inputs(root):
    file = root / "hook-inputs.jsonl"
    return (
        [json.loads(line) for line in file.read_text().splitlines()]
        if file.exists()
        else []
    )


@asynccontextmanager
async def responses(root: Path, raw_patch: str):
    root.mkdir(exist_ok=True)
    requests, errors = [], []
    original = {
        "type": "custom_tool_call",
        "id": "provider-patch-item",
        "call_id": "patch-hook",
        "name": "apply_patch",
        "input": raw_patch,
    }

    async def receive(reader, writer):
        try:
            headers = await reader.readuntil(b"\r\n\r\n")
            length = next(
                int(line.split(b":", 1)[1])
                for line in headers.split(b"\r\n")
                if line.lower().startswith(b"content-length:")
            )
            body = await reader.readexactly(length)
            index = len(requests)
            (root / f"request-{index}.body").write_bytes(body)
            requests.append(json.loads(body))
            if index == 0:
                output = [original]
                events = [
                    {
                        "type": "response.output_item.added",
                        "output_index": 0,
                        "item": original,
                    },
                    {
                        "type": "response.output_item.done",
                        "output_index": 0,
                        "item": original,
                    },
                ]
            else:
                output = [
                    {
                        "type": "message",
                        "id": f"accepted-{index}",
                        "role": "assistant",
                        "phase": "final_answer",
                        "content": [
                            {
                                "type": "output_text",
                                "text": "Accepted",
                                "annotations": [],
                            }
                        ],
                    }
                ]
                events = []
            events.append(
                {
                    "type": "response.completed",
                    "response": {
                        "id": f"response-{index}",
                        "status": "completed",
                        "output": output,
                        "output_text": "Accepted" if index else "",
                        "usage": {"input_tokens": 10, "output_tokens": 1},
                    },
                }
            )
            payload = "".join(
                "data: " + json.dumps(event) + "\n\n" for event in events
            ).encode()
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: "
                + str(len(payload)).encode()
                + b"\r\n\r\n"
                + payload
            )
            await writer.drain()
        except Exception as exc:
            errors.append(repr(exc))
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(receive, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    adapter = OpenAIAdapter(
        LLMSettings(
            provider="custom",
            api_key="local-fixture",
            model="local-fixture",
            base_url=f"http://127.0.0.1:{port}/v1",
            wire_api="responses",
            responses_websocket=False,
            supports_custom_tools=True,
            max_tokens=128,
        )
    )
    try:
        yield adapter, requests, original
        assert not errors
    finally:
        await adapter.aclose()
        server.close()
        await server.wait_closed()


async def producer(adapter, original):
    schema = ApplyPatchTool().model_schema().to_openai_tool()
    events = [
        e
        async for e in adapter.stream_chat(
            [LLMMessage(role="user", content="Apply the owned patch")], tools=[schema]
        )
    ]
    calls = [
        c for e in events if e.type == StreamEventType.TOOL_CALL for c in e.tool_calls
    ]
    assert calls and all(
        c.id == original["call_id"] and c.arguments == {"patch": original["input"]}
        for c in calls
    )
    return calls[0]


async def batch(
    root,
    call,
    tool,
    hooks,
    *,
    permission=None,
    snapshot=None,
    metadata=None,
    approval=None,
    settings=None,
    llm=None,
):
    registry = ToolRegistry()
    registry.register(tool)
    context = ContextBuilder(workspace_root=root)
    context.append_user("Apply owned changes")
    context.append_assistant_tool_calls([deepcopy(call)])
    permission = permission or PermissionContext(
        mode="bypass", approval_policy="never", sandbox_mode="danger-full-access"
    )
    runtime = RunContext(
        context_builder=context, hook_manager=hooks, turn_environments=snapshot
    )
    tool_ctx = ToolExecutionContext(
        permission=permission,
        workspace_root=root,
        conversation_id="patch-owner",
        session_id="patch-session",
        turn_id="patch-turn",
        metadata=metadata or {},
        run_context=runtime,
    )
    if isinstance(tool, RunCommandTool):
        assert llm is not None
        stack = ConfigLayerStack(())
        model = ModelExecutionSnapshot.capture(
            AppConfig(
                llm=LLMSettings(
                    api_key="local-fixture", provider="custom", model="local-fixture"
                ),
                config_layer_stack=stack,
            ),
            llm,
        )
        runtime.model_execution = tool_ctx.model_execution = model
        runtime.exec_policy_owner = ExecPolicyOwner(
            home=root / ".command-policy", stack=stack
        )
        tool_ctx.llm = llm
        tool_ctx.sandbox_policy = SandboxPolicy(
            permission_profile=PermissionProfile.disabled(), workspace_root=root
        )
    state = AgentState(
        user_message="Apply owned changes",
        conversation_id="patch-owner",
        workspace_root=root,
        iterations=1,
    )
    checker = PermissionChecker(
        settings or PermissionSettings(require_confirm=[], require_diff_review=[]), root
    )
    events = [
        e
        async for e in execute_tool_batch(
            [call],
            ctx=context,
            state=state,
            tool_registry=registry,
            permission_checker=checker,
            approval_handler=approval,
            skill_manager=None,
            permission_context=permission,
            tool_ctx=tool_ctx,
        )
    ]
    (root / "batch-events.json").write_text(
        json.dumps([{"type": e.type, "data": e.data} for e in events], default=str)
    )
    return events, state, context


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "case", ["no-hook", "empty-feedback", "empty-update", "rewrite"]
)
async def test_responses_custom_patch_hooks_execute_authorized_input_and_keep_original_wire_after_reload(
    tmp_path, case
):
    before, after = patch("before"), patch("after")
    updated = (
        {"command": after}
        if case == "rewrite"
        else {}
        if case == "empty-update"
        else None
    )
    hooks = hooks_for(tmp_path, updated, enabled=case != "no-hook")
    expected = after if case == "rewrite" else before
    async with responses(tmp_path / "wire", before) as (adapter, requests, original):
        registry = ToolRegistry()
        registry.register(ApplyPatchTool())
        budget = TokenBudget(total=96000, response_reserve=4096)
        builder = ContextBuilder(
            llm=adapter,
            token_budget=budget,
            conversation_id="patch-owner",
            workspace_root=tmp_path,
        )
        state = AgentState(
            user_message="Apply the owned patch",
            conversation_id="patch-owner",
            workspace_root=tmp_path,
        )
        journal = ExecutionJournal("patch-owner", base_dir=tmp_path / "journals")
        runtime = AgentRuntime(enable_lease_heartbeat=False)
        session = AgentSession(
            llm=adapter,
            tool_registry=registry,
            artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
            owns_artifact_store=True,
            permission_checker=PermissionChecker(
                PermissionSettings(require_confirm=[], require_diff_review=[]), tmp_path
            ),
            agent_settings=AgentSettings(
                max_iterations=3, max_turn_seconds=15, stream_max_attempts=0
            ),
            token_budget=budget,
            context_builder=builder,
        )
        try:
            events = [
                e
                async for e in QueryEngine().submit(
                    QuerySubmission(
                        user_message=state.user_message,
                        session=session,
                        state=state,
                        runtime=AgentLoopSessionContext(
                            session_id="patch-session",
                            workspace_root=tmp_path,
                            permission_context=PermissionContext(mode="bypass"),
                            run_context=RunContext(
                                agent_runtime=runtime,
                                hook_manager=hooks,
                                execution_journal=journal,
                            ),
                        ),
                    )
                )
            ]
            assert state.terminal_status == "completed"
            assert (tmp_path / "audit.txt").read_text() == (
                "after\n" if case == "rewrite" else "before\n"
            )
            hook_inputs = inputs(tmp_path)
            if hooks:
                assert [e["hook_event_name"] for e in hook_inputs] == [
                    "PreToolUse",
                    "PostToolUse",
                ]
                assert (
                    hook_inputs[0]["tool_name"]
                    == hook_inputs[1]["tool_name"]
                    == "apply_patch"
                )
                assert hook_inputs[0]["tool_input"] == {"command": before}
                assert hook_inputs[1]["tool_input"] == {"command": expected}
                assert (
                    hook_inputs[0]["tool_use_id"]
                    == hook_inputs[1]["tool_use_id"]
                    == original["call_id"]
                )
            else:
                assert not hook_inputs
            tool_call = next(
                e
                for e in events
                if e.type == "tool_call"
                and not e.data.get("streaming_announcement")
                and e.data.get("status") != "pending"
            )
            result = next(e for e in events if e.type == "tool_result")
            digest = canonical_tool_request_digest("apply_patch", {"patch": expected})
            assert tool_call.data["args"] == {"patch": expected}
            assert (
                tool_call.data["request_digest"]
                == result.data["request_digest"]
                == state.tool_calls[0].request_digest
                == digest
            )
            snapshot = builder.export_snapshot()
            (tmp_path / "snapshot.json").write_text(json.dumps(snapshot))
            cold = ContextBuilder()
            cold.load_snapshot(json.loads((tmp_path / "snapshot.json").read_text()))
            replay = ContextBuilder()
            history = journal.reconstruct_history()
            (tmp_path / "journal-history.json").write_text(json.dumps(history))
            replay.load_snapshot({"history": history})
            for current in (builder, cold, replay):
                assistant = next(
                    m
                    for m in current._history
                    if any(
                        p.get("type") == "custom_tool_call" for p in m.provider_items
                    )
                )
                assert (
                    next(
                        p
                        for p in assistant.provider_items
                        if p.get("type") == "custom_tool_call"
                    )["input"]
                    == before
                )
                assert (
                    next(m for m in current._history if m.role == "tool").tool_call_id
                    == original["call_id"]
                )
                response_events = [
                    e
                    async for e in adapter.stream_chat(
                        current._history,
                        tools=[ApplyPatchTool().model_schema().to_openai_tool()],
                    )
                ]
                assert any(e.type == StreamEventType.DONE for e in response_events)
            assert requests[0]["tools"][0]["type"] == "custom"
            for request in requests[1:]:
                custom = [
                    i for i in request["input"] if i.get("type") == "custom_tool_call"
                ]
                outputs = [
                    i
                    for i in request["input"]
                    if i.get("type") == "custom_tool_call_output"
                ]
                assert len(custom) == len(outputs) == 1
                assert (
                    custom[0]["call_id"] == outputs[0]["call_id"] == original["call_id"]
                )
                assert custom[0]["input"] == before
                assert not any(
                    i.get("type") == "function_call_output" for i in request["input"]
                )
            (tmp_path / "observations.json").write_text(
                json.dumps(
                    {
                        "hooks": hook_inputs,
                        "events": [{"type": e.type, "data": e.data} for e in events],
                        "requests": requests,
                        "journal": [e.payload for e in journal.read_events()],
                    },
                    default=str,
                )
            )
        finally:
            await session.aclose()
            runtime.close(release_lease=True)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command",
    [
        None,
        17,
        "",
        "NOT A PATCH",
        "*** Begin Patch\n*** Environment: other\n*** Add File: audit.txt\n+escaped\n*** End Patch\n",
    ],
)
async def test_invalid_updated_command_reuses_real_schema_semantics_and_never_writes(
    tmp_path, command
):
    before = patch("before")
    hooks = hooks_for(tmp_path, {"command": command})
    async with responses(tmp_path / "wire", before) as (adapter, requests, original):
        call = await producer(adapter, original)
        events, state, _ = await batch(tmp_path, call, ApplyPatchTool(), hooks)
        result = next(e for e in events if e.type == "tool_result")
        assert result.data["is_error"] and not (tmp_path / "audit.txt").exists()
        assert inputs(tmp_path)[0]["tool_input"] == {"command": before}
        assert state.tool_calls[0].tool_input == {"patch": command}
        if not isinstance(command, str) or not command:
            assert result.data["error_kind"] == "validation_error"
            assert len(inputs(tmp_path)) == 1
        else:
            assert "patch" in result.data["summary"].lower()


@pytest.mark.asyncio
async def test_hook_rewrite_final_permission_scope_and_preview_follow_after_target(
    tmp_path,
):
    before, after = (
        patch("before", "allowed/original.txt"),
        patch("after", "outside/after.txt"),
    )
    (tmp_path / "allowed").mkdir()
    (tmp_path / "outside").mkdir()
    hooks = hooks_for(tmp_path, {"command": after})
    async with responses(tmp_path / "wire", before) as (adapter, _, original):
        call = await producer(adapter, original)
        events, state, _ = await batch(
            tmp_path,
            call,
            ApplyPatchTool(),
            hooks,
            metadata={"write_scope": ["allowed"]},
        )
        result = next(e for e in events if e.type == "tool_result")
        assert result.data["is_error"] and result.data["status"] == "blocked"
        assert (
            not (tmp_path / "allowed/original.txt").exists()
            and not (tmp_path / "outside/after.txt").exists()
        )
        assert state.tool_calls[0].tool_input == {"patch": after}
        assert any(
            e.type == "permission.decision"
            and e.data["decision"] == "deny"
            and e.data["request_digest"]
            == canonical_tool_request_digest("apply_patch", {"patch": after})
            for e in events
        )


@pytest.mark.asyncio
async def test_command_mapping_preserves_executor_private_arguments_and_recomputed_preview(
    tmp_path,
):
    before, after = patch("before", "before.txt"), patch("after", "after.txt")
    hooks = hooks_for(
        tmp_path,
        {
            "command": after,
            "_executor_owned": "HOOK_POISON",
            "environment_id": "unknown",
            "patch": patch("POISON", "poison.txt"),
        },
    )
    approvals = []

    async def approve(call_id):
        approvals.append(call_id)
        return {"action": "approve"}

    async with responses(tmp_path / "wire", before) as (adapter, _, original):
        call = await producer(adapter, original)
        call.arguments["_executor_owned"] = {"owner": "HOST_KEEP"}
        call.arguments["environment_id"] = "local"
        settings = PermissionSettings(
            require_confirm=[],
            require_diff_review=["apply_patch"],
            builtin_approval_routing=frozenset(),
        )
        events, state, _ = await batch(
            tmp_path,
            call,
            ApplyPatchTool(),
            hooks,
            permission=PermissionContext(mode="confirm"),
            approval=approve,
            settings=settings,
        )
        result = next(e for e in events if e.type == "tool_result")
        assert not result.data["is_error"]
        assert (
            (tmp_path / "after.txt").read_text() == "after\n"
            and not (tmp_path / "before.txt").exists()
            and not (tmp_path / "poison.txt").exists()
        )
        args = state.tool_calls[0].tool_input
        assert (
            args["patch"] == after
            and args["_executor_owned"] == {"owner": "HOST_KEEP"}
            and args["environment_id"] == "local"
            and "command" not in args
        )
        review = next(e for e in events if e.type == "approval_request")
        assert approvals == [original["call_id"]]
        assert review.data["request_digest"] == canonical_tool_request_digest(
            "apply_patch", args
        )
        assert "after.txt" in json.dumps(
            review.data["diff"]
        ) and "before.txt" not in json.dumps(review.data["diff"])
        assert inputs(tmp_path)[-1]["tool_input"] == {"command": after}


@pytest.mark.asyncio
async def test_ordinary_function_and_bash_keep_real_hook_rewrite_contracts(tmp_path):
    function_root = tmp_path / "function"
    function_root.mkdir()
    hooks = hooks_for(
        function_root, {"file_path": "after.txt", "content": "ordinary-after"}
    )
    events, state, _ = await batch(
        function_root,
        ToolCallEvent(
            "function-control",
            "write_file",
            {"file_path": "before.txt", "content": "ordinary-before"},
        ),
        WriteFileTool(),
        hooks,
    )
    assert not next(e for e in events if e.type == "tool_result").data["is_error"]
    assert (function_root / "after.txt").read_text() == "ordinary-after" and not (
        function_root / "before.txt"
    ).exists()
    assert inputs(function_root)[0]["tool_input"] == {
        "file_path": "before.txt",
        "content": "ordinary-before",
    }
    assert inputs(function_root)[1]["tool_input"] == {
        "file_path": "after.txt",
        "content": "ordinary-after",
    }
    bash_root = tmp_path / "bash"
    bash_root.mkdir()

    def cmd(text):
        code = f"from pathlib import Path;Path('command.txt').write_text({text!r})"
        if sys.platform == "win32":
            quote = lambda v: "'" + str(v).replace("'", "''") + "'"
            return f"& {quote(sys.executable)} -c {quote(code)}"
        return f"{shlex.quote(sys.executable)} -c {shlex.quote(code)}"

    before, after = cmd("before"), cmd("after")
    shell = "powershell" if sys.platform == "win32" else "bash"
    hooks = hooks_for(
        bash_root, {"command": after, "shell": "POISON", "login": True, "tty": True}
    )
    store = ArtifactStore(storage_dir=bash_root / "artifacts")
    try:
        async with responses(bash_root / "wire", patch("adapter-unused")) as (
            adapter,
            _,
            _,
        ):
            events, state, _ = await batch(
                bash_root,
                ToolCallEvent(
                    "bash-control",
                    "run_command",
                    {
                        "command": before,
                        "shell": shell,
                        "login": False,
                        "tty": False,
                        "max_chars": 1000,
                    },
                ),
                RunCommandTool(store),
                hooks,
                llm=adapter,
            )
    finally:
        await store.aclose()
    assert not next(e for e in events if e.type == "tool_result").data["is_error"]
    assert (bash_root / "command.txt").read_text() == "after"
    assert (
        inputs(bash_root)[0]["tool_name"] == inputs(bash_root)[1]["tool_name"] == "Bash"
    )
    assert inputs(bash_root)[0]["tool_input"] == {"command": before} and inputs(
        bash_root
    )[1]["tool_input"] == {"command": after}
    assert (
        state.tool_calls[0].tool_input["shell"] == shell
        and state.tool_calls[0].tool_input["login"] is False
        and state.tool_calls[0].tool_input["tty"] is False
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("change_environment", [False, True])
async def test_captured_named_environment_stays_owned_through_actual_hooks_and_local_file_execution(
    tmp_path, change_environment
):
    from backend.agent.environment_selection import (
        EnvironmentConfig,
        EnvironmentConfigState,
        ThreadEnvironmentDefaults,
        ThreadEnvironments,
        TurnEnvironmentRequest,
        TurnEnvironmentSelection,
    )
    from backend.environments.manager import EnvironmentManager
    from backend.workspace.executor_local import LocalExecutionEnvironmentBackend
    from backend.tests.environments.test_environments import PEER, configure

    main, other, config_root = (
        tmp_path / "main",
        tmp_path / "other",
        tmp_path / "manager",
    )
    for root in (main, other, config_root):
        root.mkdir()
    (other / "sentinel.txt").write_text("OTHER_UNCHANGED")
    configure(
        config_root,
        [
            {
                "id": "other",
                "program": sys.executable,
                "args": [str(PEER)],
                "cwd": str(other),
            }
        ],
        default="local",
        include_local=True,
    )
    defaults = ThreadEnvironmentDefaults(
        EnvironmentConfig(
            PermissionProfile.disabled(),
            (main.as_uri(),),
            sandbox_mode="danger-full-access",
        ),
        "disabled",
    )

    async def actual_config(selection, config, environment, peer_info):
        return config

    class NamedPatch(ApplyPatchTool):
        execution_environment_fields = ("environment_id",)

        def __init__(self):
            self.observed = []

        def get_schema(self):
            schema = super().get_schema()
            return replace(
                schema,
                parameters={
                    **schema.parameters,
                    "properties": {
                        **schema.parameters["properties"],
                        "environment_id": {"type": "string"},
                    },
                    "required": ["patch", "environment_id"],
                },
            )

        async def execute(self, args, context=None):
            self.observed.append(
                (
                    deepcopy(args),
                    context.named_turn_environments[
                        "environment_id"
                    ].selection.environment_id,
                    context.turn_environment.environment,
                )
            )
            return await super().execute(args, context)

    async with EnvironmentManager(
        config_root, local_backend=LocalExecutionEnvironmentBackend(), environ={}
    ) as manager:
        async with ThreadEnvironments(
            manager, defaults, resolve_config=actual_config
        ) as owner:
            await owner.update_selections(
                TurnEnvironmentSelection.from_request(
                    TurnEnvironmentRequest(
                        name,
                        root.as_uri(),
                        (root.as_uri(),),
                        EnvironmentConfigState.from_thread(),
                    )
                )
                for name, root in (("local", main), ("other", other))
            )
            snapshot = await owner.snapshot()
            try:
                assert {
                    e.selection.environment_id for e in snapshot.turn_environments()
                } == {"local", "other"}
                before, after = patch("before"), patch("after")
                hooks = hooks_for(
                    main,
                    {
                        "command": after,
                        "environment_id": "other" if change_environment else "local",
                        "_executor_owned": "HOOK_POISON",
                    },
                )
                async with responses(main / "wire", before) as (adapter, _, original):
                    call = await producer(adapter, original)
                    call.arguments.update(
                        environment_id="local", _executor_owned="HOST_KEEP"
                    )
                    tool = NamedPatch()
                    events, state, _ = await batch(
                        main, call, tool, hooks, snapshot=snapshot
                    )
                    result = next(e for e in events if e.type == "tool_result")
                    assert inputs(main)[0]["tool_input"] == {"command": before}
                    assert (
                        other / "sentinel.txt"
                    ).read_text() == "OTHER_UNCHANGED" and not (
                        other / "audit.txt"
                    ).exists()
                    if change_environment:
                        assert (
                            result.data["is_error"]
                            and "cannot change the tool environment"
                            in result.data["summary"]
                        )
                        assert not tool.observed and not (main / "audit.txt").exists()
                    else:
                        assert (
                            not result.data["is_error"]
                            and (main / "audit.txt").read_text() == "after\n"
                        )
                        assert (
                            len(tool.observed) == 1
                            and tool.observed[0][0]["patch"] == after
                            and tool.observed[0][0]["_executor_owned"] == "HOST_KEEP"
                            and tool.observed[0][1] == "local"
                        )
                        assert tool.observed[0][2] is next(
                            e.environment
                            for e in snapshot.turn_environments()
                            if e.selection.environment_id == "local"
                        )
                        assert inputs(main)[1]["tool_input"] == {"command": after}
            finally:
                await snapshot.aclose()
