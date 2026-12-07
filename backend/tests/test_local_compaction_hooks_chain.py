from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from copy import deepcopy
import json
from pathlib import Path
import shlex
import sys

import pytest

import backend.agent.compaction as production_compaction
from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.tool_batch_execution import execute_tool_batch
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, LLMSettings, PermissionSettings
from backend.hooks.manager import HookManager
from backend.hooks.models import HookTrustStatus
from backend.llm.base import StreamEventType, ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.read_file import ReadFileTool
from backend.tools.registry import ToolRegistry


PRE = "\nPRE_HOOK_SCOPE_检查 本任务接下来只能修改 docs/，不要写 src/。\n"
POST = "\nPOST_HOOK_SCOPE_🧪 下一步仍要保留公开返回类型。\n"
MARKERS = ("PRE_HOOK_SCOPE_检查", "POST_HOOK_SCOPE_🧪")


def configured_hooks(root: Path, mode: str) -> HookManager | None:
    if mode == "disabled":
        return None
    script = root / "observe-tool-hooks.py"
    script.write_text(
        "import json,pathlib,sys\n"
        "root=pathlib.Path(__file__).parent\n"
        "item=json.load(sys.stdin)\n"
        "with (root/'hook-inputs.jsonl').open('a',encoding='utf-8') as log:\n"
        " log.write(json.dumps(item,ensure_ascii=False)+'\\n')\n"
        f"contexts={{'PreToolUse':{PRE!r},'PostToolUse':{POST!r}}}\n"
        "event=item['hook_event_name']\n"
        f"output={{'hookSpecificOutput':{{'hookEventName':event,'additionalContext':contexts[event]}}}} if {mode == 'context'!r} else {{}}\n"
        "raw=json.dumps(output,ensure_ascii=False)\n"
        "with (root/'hook-outputs.jsonl').open('a',encoding='utf-8') as log:log.write(raw+'\\n')\n"
        "print(raw)\n",
        encoding="utf-8",
    )
    if sys.platform == "win32":
        quote = lambda value: "'" + str(value).replace("'", "''") + "'"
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
                event: [{"matcher": "read_file", "hooks": [handler]}]
                for event in ("PreToolUse", "PostToolUse")
            }
        },
        workspace_root=root,
    )
    assert len(manager.snapshot.executable_entries) == 2
    assert all(
        entry.trust_status == HookTrustStatus.TRUSTED
        for entry in manager.snapshot.executable_entries
    )
    return manager


@asynccontextmanager
async def model_receiver(root: Path):
    """Return only the conversation actually received by the summary model."""
    root.mkdir()
    requests, errors, writers = [], [], set()

    async def receive(reader, writer):
        writers.add(writer)
        try:
            headers = await reader.readuntil(b"\r\n\r\n")
            length = next(
                int(line.split(b":", 1)[1])
                for line in headers.split(b"\r\n")
                if line.lower().startswith(b"content-length:")
            )
            raw = await reader.readexactly(length)
            index = len(requests)
            (root / f"request-{index}.headers").write_bytes(headers)
            (root / f"request-{index}.body").write_bytes(raw)
            request = json.loads(raw)
            requests.append(request)
            if headers.startswith(b"POST /v1/chat/completions "):
                # Echo only the actual history, excluding the synthesized
                # compact input and base instructions. Do not invent markers.
                text = json.dumps([message for message in request["messages"][:-1]
                    if message["role"] != "system"], ensure_ascii=False, separators=(",", ":"))
                chunks = [
                    {
                        "id": f"chat-{index}",
                        "object": "chat.completion.chunk",
                        "model": "local-fixture",
                        "choices": [
                            {
                                "index": 0,
                                "delta": {"role": "assistant", "content": text},
                                "finish_reason": None,
                            }
                        ],
                    },
                    {
                        "id": f"chat-{index}",
                        "object": "chat.completion.chunk",
                        "model": "local-fixture",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                        "usage": {
                            "prompt_tokens": 100,
                            "completion_tokens": 20,
                            "total_tokens": 120,
                        },
                    },
                ]
                payload = (
                    "".join(
                        "data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n"
                        for chunk in chunks
                    )
                    + "data: [DONE]\n\n"
                ).encode()
            else:
                assert headers.startswith(b"POST /v1/responses ")
                output = [
                    {
                        "type": "message",
                        "id": f"accepted-{index}",
                        "role": "assistant",
                        "phase": "final_answer",
                        "content": [
                            {
                                "type": "output_text",
                                "text": "Received the current history.",
                                "annotations": [],
                            }
                        ],
                    }
                ]
                response = {
                    "type": "response.completed",
                    "response": {
                        "id": f"responses-{index}",
                        "status": "completed",
                        "output": output,
                        "usage": {"input_tokens": 100, "output_tokens": 20},
                    },
                }
                payload = (
                    "data: " + json.dumps(response, ensure_ascii=False) + "\n\n"
                ).encode()
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: "
                + str(len(payload)).encode()
                + b"\r\n\r\n"
                + payload
            )
            await writer.drain()
        except Exception as error:
            errors.append(repr(error))
        finally:
            writer.close()
            await writer.wait_closed()
            writers.discard(writer)

    server = await asyncio.start_server(receive, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    settings = dict(
        provider="custom",
        api_key="local-fixture",
        model="local-fixture",
        base_url=f"http://127.0.0.1:{port}/v1",
        native_compaction=False,
        max_tokens=4096,
    )
    chat = OpenAIAdapter(LLMSettings(**settings, wire_api="chat"))
    responses = OpenAIAdapter(
        LLMSettings(**settings, wire_api="responses", responses_websocket=False)
    )
    try:
        yield chat, responses, requests, errors
    finally:
        await chat.aclose()
        await responses.aclose()
        server.close()
        await server.wait_closed()
        for writer in list(writers):
            writer.close()
            await writer.wait_closed()
        (root / "receiver-lifecycle.json").write_text(
            json.dumps(
                {
                    "requests": len(requests),
                    "errors": errors,
                    "serverClosed": True,
                    "writersClosed": True,
                },
                indent=2,
            )
        )


async def read_with_hooks(root, builder, state, store, hooks):
    (root / "evidence.txt").write_text(
        "READ_BODY_原件 Preserve this actual file.\n", encoding="utf-8"
    )
    registry = ToolRegistry()
    registry.register(ReadFileTool(store))
    call = ToolCallEvent("read-evidence", "read_file", {"file_path": "evidence.txt"})
    builder.append_assistant_tool_calls([deepcopy(call)])
    permission = PermissionContext(
        mode="bypass", approval_policy="never", sandbox_mode="danger-full-access"
    )
    context = ToolExecutionContext(
        permission,
        workspace_root=root,
        conversation_id="hook-compaction",
        session_id="hook-session",
        turn_id="hook-turn",
        artifact_store=store,
        run_context=RunContext(context_builder=builder, hook_manager=hooks),
    )
    events = [
        event
        async for event in execute_tool_batch(
            [call],
            ctx=builder,
            state=state,
            tool_registry=registry,
            permission_checker=PermissionChecker(
                PermissionSettings(require_confirm=[], require_diff_review=[]), root
            ),
            approval_handler=None,
            skill_manager=None,
            permission_context=permission,
            tool_ctx=context,
        )
    ]
    (root / "batch-events.json").write_text(
        json.dumps(
            [{"type": event.type, "data": event.data} for event in events],
            ensure_ascii=False,
            default=str,
        )
    )
    result = next(event for event in events if event.type == "tool_result")
    assert not result.data["is_error"] and "READ_BODY_原件" in result.data["summary"]
    assert state.tool_calls[0].tool_name == "read_file"
    assert (root / "evidence.txt").read_text(
        encoding="utf-8"
    ) == "READ_BODY_原件 Preserve this actual file.\n"
    hook_messages = [
        message
        for message in builder._history
        if message.content_kind == "hooks.additional_context"
    ]
    if hooks is not None:
        received = [
            json.loads(line)
            for line in (root / "hook-inputs.jsonl").read_text().splitlines()
        ]
        assert [item["hook_event_name"] for item in received] == [
            "PreToolUse",
            "PostToolUse",
        ]
        assert all(
            item["tool_name"] == "read_file" and item["tool_use_id"] == call.id
            for item in received
        )
        assert all(item["tool_input"] == call.arguments for item in received)
    return hook_messages


async def send_history(adapter, builder, state):
    events = [
        event
        async for event in adapter.stream_chat(
            await builder.build(state, allow_time_based_microcompact=False)
        )
    ]
    assert any(event.type == StreamEventType.DONE for event in events)


async def verify_cold_requests(
    root, builder, state, chat, responses, requests, expected_markers
):
    snapshot = builder.export_snapshot()
    (root / "snapshot.json").write_text(json.dumps(snapshot, ensure_ascii=False))
    cold = ContextBuilder(llm=chat, workspace_root=root)
    cold.load_snapshot(json.loads((root / "snapshot.json").read_text()))
    assert cold.export_snapshot()["compaction_count"] == 1
    assert [message.content for message in cold._history if message.is_user_input] == [
        message.content for message in builder._history if message.is_user_input
    ]
    await send_history(chat, builder, state)
    await send_history(chat, cold, state)
    response_cold = ContextBuilder(llm=responses, workspace_root=root)
    response_cold.load_snapshot(json.loads((root / "snapshot.json").read_text()))
    await send_history(responses, response_cold, state)
    assert len(requests) == 5
    for request in requests[2:]:
        wire = json.dumps(request, ensure_ascii=False)
        for marker in expected_markers:
            assert wire.count(marker) == 1
        assert "READ_BODY_原件" in wire and "RECENT_TAIL" in wire
    assert "input" in requests[-1] and "messages" not in requests[-1]
    return cold


@pytest.mark.asyncio
@pytest.mark.parametrize("manual", [False, True])
@pytest.mark.parametrize("hook_mode", ["context", "noop", "disabled"])
async def test_real_hook_developer_prefix_enters_summary_and_cold_chat_responses(
    tmp_path, manual, hook_mode
):
    assert (
        Path(production_compaction.__file__)
        .resolve()
        .is_relative_to(Path(__file__).resolve().parents[2])
    )
    hooks = configured_hooks(tmp_path, hook_mode)
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    try:
        async with model_receiver(tmp_path / "wire") as (
            chat,
            responses,
            requests,
            errors,
        ):
            builder = ContextBuilder(
                llm=chat, workspace_root=tmp_path, conversation_id="hook-compaction"
            )
            state = AgentState(
                user_message="USER_SCOPE Keep the original public API.",
                workspace_root=tmp_path,
                conversation_id="hook-compaction",
                iterations=1,
            )
            await builder.start_turn(state.user_message, state)
            builder.append_assistant(
                "ASSISTANT_BODY The actual read will establish the current file."
            )
            hook_messages = await read_with_hooks(
                tmp_path, builder, state, store, hooks
            )
            expected = list(MARKERS) if hook_mode == "context" else []
            assert [message.content for message in hook_messages] == (
                [PRE, POST] if expected else []
            )
            assert all(
                message.role == "developer" and not message.is_user_input
                for message in hook_messages
            )
            metadata = deepcopy([message.content_metadata for message in hook_messages])
            builder.append_assistant("RECENT_TAIL Continue from the checked file.")
            builder._agent_settings = AgentSettings(
                compaction_keep_recent_tokens=builder._history_token_estimates[-1]
            )
            cut = (
                len(builder._history)
                if manual
                else builder._compaction_cut(
                    builder._agent_settings.compaction_keep_recent_tokens
                )
            )
            assert cut == len(builder._history) - (0 if manual else 1)
            assert all(
                builder._history.index(message) < cut for message in hook_messages
            )
            assert (
                not builder.token_budget_enabled
                and not chat.capabilities.native_compaction
            )
            await send_history(chat, builder, state)
            before = builder.export_snapshot()
            (tmp_path / "before.json").write_text(
                json.dumps(before, ensure_ascii=False)
            )
            summary = await builder.compact(manual=manual)
            (tmp_path / "summary.txt").write_text(summary, encoding="utf-8")
            (tmp_path / "after-compact.json").write_text(
                json.dumps(builder.export_snapshot(), ensure_ascii=False)
            )
            assert len(requests) == 2 and not errors
            prompt = json.dumps(requests[1]["messages"][:-1], ensure_ascii=False, separators=(",", ":"))
            cold = await verify_cold_requests(
                tmp_path, builder, state, chat, responses, requests, expected
            )
            for marker in expected:
                assert json.dumps(requests[0], ensure_ascii=False).count(marker) == 1
                assert prompt.count(marker) == summary.count(marker) == 1
            if expected:
                hook_input = [message for message in requests[1]["messages"][:-1]
                    if any(marker in str(message.get("content")) for marker in expected)]
                assert len(hook_input) == 2
                assert all(message["role"] == "developer" for message in hook_input)
                assert prompt.index(MARKERS[0]) < prompt.index(MARKERS[1])
                # Provenance is host-owned metadata, not synthesized model text.
                assert [message.content_metadata for message in hook_messages] == metadata
                assert all(json.dumps(item, ensure_ascii=False, separators=(",", ":")) not in prompt
                    for item in metadata)
            assert (
                "USER_SCOPE" in prompt
                and "ASSISTANT_BODY" in prompt
                and "READ_BODY_原件" in prompt
            )
            [receipt] = [message for message in requests[1]["messages"]
                if message.get("role") == "tool" and message.get("tool_call_id") == "read-evidence"]
            assert receipt["name"] == "read_file" and "READ_BODY_原件" in receipt["content"]
            assert ("RECENT_TAIL" in prompt) == manual
            assert not any(
                message.content_kind == "hooks.additional_context"
                for message in builder._history
            )
            assert [message.content_metadata for message in hook_messages] == metadata
            assert [
                cold._strip_trusted_runtime_context(message)
                for message in cold._history
                if message.is_user_input
            ] == [state.user_message]
            assert not errors
            (tmp_path / "observations.json").write_text(
                json.dumps(
                    {
                        "manual": manual,
                        "hookMode": hook_mode,
                        "cut": cut,
                        "hookMetadata": metadata,
                        "requests": requests,
                        "summary": summary,
                        "after": builder.export_snapshot(),
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
    finally:
        if hooks is not None:
            await hooks.finalize_async_hooks()
        await store.aclose()


@pytest.mark.asyncio
async def test_recent_hook_tail_remains_once_and_is_not_summarized_or_recreated(
    tmp_path,
):
    assert (
        Path(production_compaction.__file__)
        .resolve()
        .is_relative_to(Path(__file__).resolve().parents[2])
    )
    hooks = configured_hooks(tmp_path, "context")
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    try:
        async with model_receiver(tmp_path / "wire") as (
            chat,
            responses,
            requests,
            errors,
        ):
            builder = ContextBuilder(
                llm=chat, workspace_root=tmp_path, conversation_id="hook-compaction"
            )
            old = AgentState(
                user_message="OLDER_USER Preserve the earlier request.",
                workspace_root=tmp_path,
            )
            await builder.start_turn(old.user_message, old)
            builder.append_assistant("OLDER_WORK settled. " * 1000)
            recent_start = len(builder._history)
            state = AgentState(
                user_message="RECENT_USER Read the current evidence.",
                workspace_root=tmp_path,
                iterations=1,
            )
            await builder.start_turn(state.user_message, state)
            hook_messages = await read_with_hooks(
                tmp_path, builder, state, store, hooks
            )
            assert [message.content for message in hook_messages] == [PRE, POST]
            metadata = deepcopy([message.content_metadata for message in hook_messages])
            builder.append_assistant("RECENT_TAIL Continue the recent read.")
            keep = sum(builder._history_token_estimates[recent_start:])
            builder._agent_settings = AgentSettings(compaction_keep_recent_tokens=keep)
            assert builder._compaction_cut(keep) == recent_start
            assert all(
                builder._history.index(message) >= recent_start
                for message in hook_messages
            )
            await send_history(chat, builder, state)
            (tmp_path / "before.json").write_text(
                json.dumps(builder.export_snapshot(), ensure_ascii=False)
            )
            summary = await builder.compact()
            (tmp_path / "summary.txt").write_text(summary, encoding="utf-8")
            (tmp_path / "after-compact.json").write_text(
                json.dumps(builder.export_snapshot(), ensure_ascii=False)
            )
            prompt = json.dumps(requests[1]["messages"][:-1], ensure_ascii=False, separators=(",", ":"))
            assert "OLDER_USER" in prompt and "OLDER_WORK" in prompt
            assert "RECENT_USER" not in prompt and "READ_BODY_原件" not in prompt
            assert not any(marker in prompt or marker in summary for marker in MARKERS)
            remaining = [
                message
                for message in builder._history
                if message.content_kind == "hooks.additional_context"
            ]
            assert len(remaining) == 2 and all(
                left is right for left, right in zip(remaining, hook_messages)
            )
            assert [message.content_metadata for message in remaining] == metadata
            cold = await verify_cold_requests(
                tmp_path, builder, state, chat, responses, requests, MARKERS
            )
            assert [
                (message.role, message.content, message.content_metadata)
                for message in cold._history
                if message.content_kind == "hooks.additional_context"
            ] == [("developer", PRE, metadata[0]), ("developer", POST, metadata[1])]
            assert not errors
            (tmp_path / "observations.json").write_text(
                json.dumps(
                    {
                        "cut": recent_start,
                        "hookMetadata": metadata,
                        "summary": summary,
                        "requests": requests,
                        "after": builder.export_snapshot(),
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
    finally:
        await hooks.finalize_async_hooks()
        await store.aclose()
