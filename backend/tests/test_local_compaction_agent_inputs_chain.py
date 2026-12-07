from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from copy import deepcopy
import json

import pytest

from backend.agent.compaction import format_compaction_history
from backend.agent.context import ContextBuilder
from backend.agent.mailbox_delivery import inject_parent_notifications, inject_subagent_mailbox_updates
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.agent.turn_input import TurnInputQueue
from backend.config import AgentSettings, LLMSettings
from backend.llm.base import LLMMessage, StreamEventType, ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.responses_input import agent_message_response_item
from backend.tools.base import ToolResult


@asynccontextmanager
async def chat_receiver(root):
    """Echo only history actually received by the real summary adapter."""
    root.mkdir(parents=True)
    requests, errors, writers = [], [], set()

    async def receive(reader, writer):
        writers.add(writer)
        try:
            headers = await reader.readuntil(b"\r\n\r\n")
            length = next(int(line.split(b":", 1)[1]) for line in headers.split(b"\r\n")
                if line.lower().startswith(b"content-length:"))
            raw = await reader.readexactly(length)
            index = len(requests)
            (root / f"request-{index}.headers").write_bytes(headers)
            (root / f"request-{index}.body").write_bytes(raw)
            request = json.loads(raw)
            requests.append(request)
            assert headers.startswith(b"POST /v1/chat/completions ")
            # A fixture echoes only actual provider input, preserving each
            # agent message body rather than relying on a custom transcript tag.
            text = json.dumps([message for message in request["messages"][:-1]
                if message["role"] != "system"], ensure_ascii=False, separators=(",", ":"))
            chunks = [
                {"id": f"chat-{index}", "object": "chat.completion.chunk", "model": "local-fixture",
                    "choices": [{"index": 0, "delta": {"role": "assistant", "content": text}, "finish_reason": None}]},
                {"id": f"chat-{index}", "object": "chat.completion.chunk", "model": "local-fixture",
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120}},
            ]
            payload = ("".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n").encode()
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: "
                + str(len(payload)).encode() + b"\r\n\r\n" + payload)
            await writer.drain()
        except Exception as exc:
            errors.append(repr(exc))
        finally:
            writer.close()
            await writer.wait_closed()
            writers.discard(writer)

    server = await asyncio.start_server(receive, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    adapter = OpenAIAdapter(LLMSettings(provider="custom", api_key="local-fixture", model="local-fixture",
        base_url=f"http://127.0.0.1:{port}/v1", wire_api="chat", native_compaction=False, max_tokens=4096))
    try:
        yield adapter, requests, errors
    finally:
        await adapter.aclose()
        server.close()
        await server.wait_closed()
        for writer in list(writers):
            writer.close()
            await writer.wait_closed()


def runtime_at(root):
    return AgentRuntime(metrics_file=root / "metrics.jsonl", swarm_store_dir=root / "swarm",
        enable_lease_heartbeat=False)


@pytest.mark.asyncio
@pytest.mark.parametrize("manual", [False, True])
@pytest.mark.parametrize("producer", ["mailbox", "completion"])
async def test_real_v2_inputs_enter_local_summary_and_cold_chat_request(tmp_path, manual, producer):
    runtime = runtime_at(tmp_path)
    runtime.start_run(run_id="root", conversation_id="local-compaction")
    child = runtime.start_subagent(subagent_id="worker", parent_run_id="root", agent_type="default",
        agent_path_segment="inspection", resume_config={"source_spawn_version": "v2"}, background=True)
    try:
        async with chat_receiver(tmp_path / "wire") as (adapter, requests, errors):
            builder = ContextBuilder(llm=adapter)
            state = AgentState(user_message="Keep the original API and supplied evidence.", conversation_id="local-compaction")
            await builder.start_turn(state.user_message, state)
            queue = TurnInputQueue()
            queue.begin_turn("worker" if producer == "mailbox" else "root")
            run_context = RunContext(agent_runtime=runtime, turn_input_queue=queue, multi_agent_version="v2")
            if producer == "mailbox":
                runtime.send_swarm_message(sender_id="root", recipient_id="worker", content="TASK_BODY_🧪 Inspect exact revision A17.",
                    author_agent_path="/root", recipient_agent_path="/root/inspection",
                    conversation_id="local-compaction", delivery_mode="trigger_turn", notify_parent=False)
                runtime.send_swarm_message(sender_id="root", recipient_id="worker", content="LEGACY_BODY Keep the public return type.",
                    conversation_id="local-compaction", delivery_mode="queue_only", notify_parent=False)
                runtime.send_swarm_message(sender_id="root", recipient_id="worker", content="PROGRESS_BODY_检查 Preserve the measured failure.",
                    author_agent_path="/root", recipient_agent_path="/root/inspection",
                    conversation_id="local-compaction", delivery_mode="queue_only", notify_parent=False)
                count = await inject_subagent_mailbox_updates(ctx=builder, state=state,
                    metadata={"run_id": "worker", "agent_id": "worker", "agent_mode": "subagent"},
                    conversation_id="local-compaction", run_context=run_context)
                assert count == 3
                markers = ["TASK_BODY_🧪", "LEGACY_BODY", "PROGRESS_BODY_检查"]
                kinds = ["NEW_TASK", "MESSAGE"]
                author, recipient = "/root", "/root/inspection"
            else:
                assert runtime.store_subagent_result("worker", status="completed", content="FINAL_BODY_🧪 Revision A17 verified with exact evidence.",
                    agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch) is not None
                runtime.complete_subagent("worker", agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch)
                assert await inject_parent_notifications(ctx=builder, state=state, metadata={"run_id": "root"},
                    runtime=runtime, run_context=run_context, parent_run_id="root", conversation_id="local-compaction") == 1
                markers, kinds = ["FINAL_BODY_🧪"], ["FINAL_ANSWER"]
                author, recipient = "/root/inspection", "/root"
                notification, = runtime.list_parent_notifications(parent_run_id="root", conversation_id="local-compaction")
                assert notification["status"] == "delivered"
            agent_messages = [message for message in builder._history if message.provider_items]
            assert len(agent_messages) == len(kinds)
            assert all(message.input_origin == "agent" and message.content == "" and not message.is_user_input
                for message in agent_messages)
            original_items = deepcopy([message.provider_items for message in agent_messages])
            builder.append_assistant_tool_calls([ToolCallEvent("evidence", "read_file", {"path": "A17.py"})])
            builder.append_tool_result("evidence", "read_file", ToolResult("TOOL_BODY Original bytes preserved.", is_error=True))
            builder.append_assistant("RECENT_TAIL Resume the verified implementation.")
            builder._agent_settings = AgentSettings(compaction_keep_recent_tokens=builder._history_token_estimates[-1])
            assert not builder.token_budget_enabled and not adapter.capabilities.native_compaction
            cut = len(builder._history) if manual else builder._compaction_cut(builder._agent_settings.compaction_keep_recent_tokens)
            assert all(builder._history.index(message) < cut for message in agent_messages)
            assert cut == len(builder._history) - (0 if manual else 1)
            await adapter.simple_chat(builder._history)
            before = builder.export_snapshot()
            (tmp_path / "before.json").write_text(json.dumps(before, ensure_ascii=False))
            summary = await builder.compact(manual=manual)
            assert len(requests) == 2 and not errors
            prompt = json.dumps(requests[1]["messages"][:-1], ensure_ascii=False, separators=(",", ":"))
            for text in (json.dumps(requests[0], ensure_ascii=False), prompt, summary):
                for marker in markers:
                    assert marker in text
                assert [text.index(marker) for marker in markers] == sorted(text.index(marker) for marker in markers)
                for kind in kinds:
                    assert f"Message Type: {kind}" in text or f"Message Type: {kind}" in json.loads(text)["messages"][1]["content"]
            assert [message.provider_items for message in agent_messages] == original_items
            assert state.user_message in prompt and "TOOL_BODY" in prompt and "A17.py" in prompt
            assert ("RECENT_TAIL" in prompt) == manual
            assert [message.provider_items for message in agent_messages] == original_items
            assert not any(message.provider_items for message in builder._history)
            snapshot_path = tmp_path / "snapshot.json"
            snapshot_path.write_text(json.dumps(builder.export_snapshot(), ensure_ascii=False))
            cold = ContextBuilder(llm=adapter)
            cold.load_snapshot(json.loads(snapshot_path.read_text()))
            assert cold.export_snapshot()["compaction_count"] == 1
            assert [message.content for message in cold._history if message.is_user_input] == [state.user_message]
            for current in (builder, cold):
                events = [event async for event in adapter.stream_chat(await current.build(state, allow_time_based_microcompact=False))]
                assert any(event.type == StreamEventType.DONE for event in events)
            assert len(requests) == 4 and not errors
            for request in requests[2:]:
                wire = json.dumps(request, ensure_ascii=False)
                for marker in markers + ["TOOL_BODY", "RECENT_TAIL"]:
                    assert marker in wire
                assert state.user_message in wire and "is_user_input" not in wire
    finally:
        await runtime.aclose(release_lease=True)


def test_multiple_native_items_keep_identity_order_and_ignore_stale_text_projection():
    items = [agent_message_response_item(author="/root/a", recipient="/root", content="FIRST_BODY",
        trigger_turn=False), agent_message_response_item(author="/root/b", recipient="/root", content="SECOND_BODY",
        trigger_turn=False, message_type="FINAL_ANSWER")]
    before = deepcopy(items)
    message = LLMMessage(role="user", content="STALE_PROJECTION", input_origin="agent", provider_items=items)
    plain = LLMMessage(role="user", content="<system-reminder>\nTrusted runtime\n</system-reminder>\n\nLiteral request",
        is_user_input=True, runtime_context="Trusted runtime")
    formatted = format_compaction_history([plain, message])
    assert plain.content in formatted and "STALE_PROJECTION" not in formatted
    assert formatted.index("FIRST_BODY") < formatted.index("SECOND_BODY")
    assert '"author":"/root/a","recipient":"/root"' in formatted
    assert '"author":"/root/b","recipient":"/root"' in formatted
    assert "Message Type: FINAL_ANSWER" in formatted and items == before


@pytest.mark.asyncio
@pytest.mark.parametrize("manual", [False, True])
async def test_encrypted_agent_input_rejects_local_summary_before_http_and_preserves_snapshot(tmp_path, manual):
    async with chat_receiver(tmp_path / "wire") as (adapter, requests, errors):
        builder = ContextBuilder(llm=adapter)
        state = AgentState(user_message="Keep opaque collaboration intact.")
        await builder.start_turn(state.user_message, state)
        native = agent_message_response_item(author="/root/a", recipient="/root", encrypted_content="OPAQUE_CIPHERTEXT",
            trigger_turn=False)
        builder.append_agent_input_messages([{"content": "", "provider_items": [native]}])
        builder.append_assistant("RECENT_TAIL")
        builder._agent_settings = AgentSettings(compaction_keep_recent_tokens=builder._history_token_estimates[-1])
        before = builder.export_snapshot()
        with pytest.raises(ValueError, match="Encrypted agent messages require the Responses API"):
            await builder.compact(manual=manual)
        assert builder.export_snapshot() == before and requests == [] and errors == []
