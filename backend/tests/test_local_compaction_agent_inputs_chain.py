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
from backend.agent.turn_iteration_execution import TurnIterationExecutor
from backend.config import AgentSettings, LLMSettings
from backend.llm.base import LLMMessage, StreamEventType, ToolCallEvent, estimate_responses_item_tokens
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.responses_input import agent_message_response_item
from backend.tools.base import ToolResult


@asynccontextmanager
async def chat_receiver(root, *, response_text=None, overflow_marker=None, request_observer=None):
    """Capture real adapter requests, then echo history or return a fixed summary."""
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
            if request_observer is not None:
                await request_observer(index, request)
            # A fixture echoes only actual provider input, preserving each
            # agent message body rather than relying on a custom transcript tag.
            if overflow_marker and overflow_marker in json.dumps(request, ensure_ascii=False):
                payload = json.dumps({"error": {"message": "Context window exceeded",
                    "type": "invalid_request_error", "code": "context_length_exceeded"}}).encode()
                writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: "
                    + str(len(payload)).encode() + b"\r\n\r\n" + payload)
                await writer.drain()
                return
            text = response_text if response_text is not None else json.dumps(
                [message for message in request["messages"][:-1] if message["role"] != "system"],
                ensure_ascii=False, separators=(",", ":"))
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
            await adapter.simple_chat(builder._history)
            # This fixture has just completed ordinary inference. Production
            # execution records that delivery checkpoint before later compaction.
            builder.mark_regular_inference_sampled(list(builder._history))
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
            assert "RECENT_TAIL" in prompt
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


@pytest.mark.asyncio
@pytest.mark.parametrize("manual", [False, True])
async def test_unsampled_completion_survives_local_compaction_first_wire_and_cold_restore(tmp_path, manual):
    runtime = runtime_at(tmp_path)
    run_record = runtime.start_run(run_id="root", conversation_id="pending-local-mail")
    queue = TurnInputQueue()
    queue.begin_turn("root")
    run_context = RunContext(agent_runtime=runtime, turn_input_queue=queue, multi_agent_version="v2")

    def complete_worker(worker_id, content):
        child = runtime.start_subagent(subagent_id=worker_id, parent_run_id="root", agent_type="default",
            agent_path_segment=worker_id, resume_config={"source_spawn_version": "v2"}, background=True)
        assert runtime.store_subagent_result(worker_id, status="completed", content=content,
            agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch) is not None
        runtime.complete_subagent(worker_id, agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch)

    async def inject(builder, state):
        return await inject_parent_notifications(ctx=builder, state=state, metadata={"run_id": "root"},
            runtime=runtime, run_context=run_context, parent_run_id="root", conversation_id="pending-local-mail")

    try:
        async with chat_receiver(tmp_path / "wire", response_text="SUMMARY_WITHOUT_MAIL") as (adapter, requests, errors):
            builder = ContextBuilder(llm=adapter)
            state = AgentState(user_message="Keep admitted caller input.", conversation_id="pending-local-mail")
            await builder.start_turn(state.user_message, state)
            complete_worker("sampled", "ALREADY_SAMPLED_BODY")
            assert await inject(builder, state) == 1
            initial_messages = await builder.build(state, allow_time_based_microcompact=False)
            initial_events = [event async for event in adapter.stream_chat(initial_messages)]
            assert any(event.type == StreamEventType.DONE for event in initial_events)
            builder.mark_regular_inference_sampled(initial_messages)
            executor = object.__new__(TurnIterationExecutor)
            executor.agent_state, executor.runtime, executor.run_record = state, runtime, run_record
            await executor._ack_consumed_parent_notifications_async(sampled_messages=initial_messages)
            sampled_through = builder._sampled_through_timestamp_ms

            complete_worker("pending", "UNSAMPLED_FINAL_BODY_🧪 Exact child evidence.")
            assert await inject(builder, state) == 1
            pending_message, = [message for message in builder._history
                if message.input_origin == "agent" and message.timestamp_ms > sampled_through]
            original_pending = deepcopy(pending_message)
            pending_ids = deepcopy(state.prompt_context["delivered_parent_notification_ids"])
            pending_evidence = deepcopy(state.prompt_context["delivered_parent_notification_evidence"])
            admitted_after_mail = "CALLER_AFTER_PENDING_MAIL"
            await builder.start_turn(admitted_after_mail,
                AgentState(user_message=admitted_after_mail, conversation_id=state.conversation_id))
            builder.append_assistant("Completed work before compaction.")
            before = builder.export_snapshot()
            (tmp_path / "before.json").write_text(json.dumps(before, ensure_ascii=False))
            first_compact_request = len(requests)
            summary = await builder.compact(restore_state=state, manual=manual)
            assert summary == "SUMMARY_WITHOUT_MAIL" and "UNSAMPLED_FINAL_BODY" not in summary
            assert len(requests) == first_compact_request + 1 and not errors
            summary_input = json.dumps(requests[first_compact_request], ensure_ascii=False)
            assert "UNSAMPLED_FINAL_BODY_🧪" in summary_input and "Message Type: FINAL_ANSWER" in summary_input
            assert "ALREADY_SAMPLED_BODY" in summary_input
            assert builder._sampled_through_timestamp_ms == sampled_through

            # No second admission/injection occurs here: these are the first
            # ordinary requests built immediately after the local replacement.
            snapshot_path = tmp_path / "snapshot.json"
            snapshot_path.write_text(json.dumps(builder.export_snapshot(), ensure_ascii=False))
            cold = ContextBuilder(llm=adapter)
            cold.load_snapshot(json.loads(snapshot_path.read_text()))
            cold_state = deepcopy(state)
            live_messages = None
            first_wire = len(requests)
            for current, current_state in ((builder, state), (cold, cold_state)):
                messages = await current.build(current_state, allow_time_based_microcompact=False)
                if current is builder:
                    live_messages = messages
                events = [event async for event in adapter.stream_chat(messages)]
                assert any(event.type == StreamEventType.DONE for event in events)
                assert current._sampled_through_timestamp_ms == sampled_through
            for request in requests[first_wire:]:
                wire = json.dumps(request, ensure_ascii=False)
                assert "Message Type: FINAL_ANSWER" in wire and "UNSAMPLED_FINAL_BODY_🧪" in wire
                assert "ALREADY_SAMPLED_BODY" not in wire
                assert wire.index("SUMMARY_WITHOUT_MAIL") < wire.index("UNSAMPLED_FINAL_BODY_🧪") < wire.index(admitted_after_mail)
            assert len(requests[first_wire:]) == 2 and not errors
            retained, = [message for message in builder._history if message.input_origin == "agent"]
            assert retained == original_pending and retained is not pending_message
            summary_index = next(index for index, message in enumerate(builder._history)
                if "SUMMARY_WITHOUT_MAIL" in message.content)
            caller_index = next(index for index, message in enumerate(builder._history)
                if message.is_user_input and message.content == admitted_after_mail)
            assert summary_index < builder._history.index(retained) < caller_index
            assert state.prompt_context["delivered_parent_notification_ids"] == pending_ids
            assert state.prompt_context["delivered_parent_notification_evidence"] == pending_evidence
            assert await inject(builder, state) == 0
            notifications = runtime.list_parent_notifications(parent_run_id="root", conversation_id=state.conversation_id)
            assert [item["status"] for item in notifications if item["notification_id"] in pending_ids] == ["delivered"]
            assert live_messages is not None
            builder.mark_regular_inference_sampled(live_messages)
            await executor._ack_consumed_parent_notifications_async(sampled_messages=live_messages)
            assert "delivered_parent_notification_ids" not in state.prompt_context
            assert "delivered_parent_notification_evidence" not in state.prompt_context
            notifications = runtime.list_parent_notifications(parent_run_id="root", conversation_id=state.conversation_id)
            assert [item["status"] for item in notifications if item["notification_id"] in pending_ids] == ["acked"]
    finally:
        await runtime.aclose(release_lease=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("manual", [False, True])
async def test_overflow_discarded_completion_is_not_resurrected_or_acknowledged(tmp_path, manual):
    runtime = runtime_at(tmp_path)
    run_record = runtime.start_run(run_id="root", conversation_id="trimmed-local-mail")
    child = runtime.start_subagent(subagent_id="trimmed", parent_run_id="root", agent_type="default",
        agent_path_segment="trimmed", resume_config={"source_spawn_version": "v2"}, background=True)
    assert runtime.store_subagent_result("trimmed", status="completed", content="TRIM_ON_OVERFLOW Exact child result.",
        agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch) is not None
    runtime.complete_subagent("trimmed", agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch)
    queue = TurnInputQueue()
    queue.begin_turn("root")
    run_context = RunContext(agent_runtime=runtime, turn_input_queue=queue, multi_agent_version="v2")
    try:
        async with chat_receiver(tmp_path / "wire", response_text="FINAL_TRIMMED_SUMMARY",
                overflow_marker="TRIM_ON_OVERFLOW") as (adapter, requests, errors):
            builder = ContextBuilder(llm=adapter)
            state = AgentState(user_message="Original caller request.", conversation_id="trimmed-local-mail")
            await builder.start_turn(state.user_message, state)

            async def inject():
                return await inject_parent_notifications(ctx=builder, state=state, metadata={"run_id": "root"},
                    runtime=runtime, run_context=run_context, parent_run_id="root", conversation_id=state.conversation_id)

            assert await inject() == 1
            pending, = [message for message in builder._history if message.input_origin == "agent"]
            original_pending = deepcopy(pending.provider_items)
            notification_id, = state.prompt_context["delivered_parent_notification_ids"]
            builder.append_assistant("Surviving work after the oversized prefix.")
            (tmp_path / "before.json").write_text(json.dumps(builder.export_snapshot(), ensure_ascii=False))
            assert await builder.compact(restore_state=state, manual=manual) == "FINAL_TRIMMED_SUMMARY"
            assert len(requests) == 3 and not errors
            assert all("TRIM_ON_OVERFLOW" in json.dumps(request) for request in requests[:2])
            assert "TRIM_ON_OVERFLOW" not in json.dumps(requests[2])
            assert not any(message.input_origin == "agent" for message in builder._history)
            assert "delivered_parent_notification_ids" not in state.prompt_context
            assert "delivered_parent_notification_evidence" not in state.prompt_context
            (tmp_path / "snapshot.json").write_text(json.dumps(builder.export_snapshot(), ensure_ascii=False))
            messages = await builder.build(state, allow_time_based_microcompact=False)
            events = [event async for event in adapter.stream_chat(messages)]
            assert any(event.type == StreamEventType.DONE for event in events)
            assert "TRIM_ON_OVERFLOW" not in json.dumps(requests[-1]) and not errors
            builder.mark_regular_inference_sampled(messages)
            executor = object.__new__(TurnIterationExecutor)
            executor.agent_state, executor.runtime, executor.run_record = state, runtime, run_record
            await executor._ack_consumed_parent_notifications_async(sampled_messages=messages)
            notification, = runtime.list_parent_notifications(parent_run_id="root", conversation_id=state.conversation_id)
            assert notification["notification_id"] == notification_id and notification["status"] == "delivered"
            # The actual runtime outbox can replay an item removed by the final
            # successful compactor input; no summary creates a false delivery ACK.
            assert await inject() == 1
            replayed, = [message for message in builder._history if message.input_origin == "agent"]
            assert replayed.provider_items == original_pending
            assert state.prompt_context["delivered_parent_notification_ids"] == [notification_id]
    finally:
        await runtime.aclose(release_lease=True)


def agent_item_with_exact_tokens(tokens, marker, *, author="/root/worker"):
    item = agent_message_response_item(author=author, recipient="/root", content=marker,
        trigger_turn=False, message_type="FINAL_ANSWER")
    part = item["content"][0]
    visible_bytes = len((item["author"] + item["recipient"] + part["text"]).encode("utf-8"))
    part["text"] += "x" * (tokens * 4 - visible_bytes)
    assert estimate_responses_item_tokens(item) == tokens
    return item


@pytest.mark.asyncio
async def test_local_pending_mail_10k_boundary_is_whole_and_keeps_summary_before_later_caller(tmp_path):
    async with chat_receiver(tmp_path / "wire", response_text="BOUNDED_SUMMARY") as (adapter, requests, errors):
        builder = ContextBuilder(llm=adapter)
        state = AgentState(user_message="Caller before mail.")
        await builder.start_turn(state.user_message, state)
        items = [agent_item_with_exact_tokens(10_000, "EXACT_10K_BODY"),
            agent_item_with_exact_tokens(10_001, "OVER_10K_BODY", author="/root/oversized")]
        original_items = deepcopy(items)
        message = builder.append_agent_input_messages([{"content": "", "provider_items": items}])
        await builder.start_turn("LATER_CALLER", AgentState(user_message="LATER_CALLER"))
        assert await builder.compact(manual=True) == "BOUNDED_SUMMARY"
        assert items == original_items and message.provider_items == original_items
        retained, = [message for message in builder._history if message.input_origin == "agent"]
        assert retained.provider_items == original_items[:1]
        assert retained.timestamp_ms == message.timestamp_ms and retained.content == ""
        events = [event async for event in adapter.stream_chat(await builder.build(state, allow_time_based_microcompact=False))]
        assert any(event.type == StreamEventType.DONE for event in events)
        wire = json.dumps(requests[-1], ensure_ascii=False)
        assert "OVER_10K_BODY" not in wire and "EXACT_10K_BODY" in wire
        assert wire.index("BOUNDED_SUMMARY") < wire.index("EXACT_10K_BODY") < wire.index("LATER_CALLER")
        assert len(requests) == 2 and not errors
        (tmp_path / "snapshot.json").write_text(json.dumps(builder.export_snapshot(), ensure_ascii=False))


@pytest.mark.asyncio
async def test_local_pending_mail_combined_budget_retains_newest_whole_items_across_two_compactions(tmp_path):
    async with chat_receiver(tmp_path / "wire", response_text="COMBINED_SUMMARY") as (adapter, requests, errors):
        builder = ContextBuilder(llm=adapter)
        old_caller = "OLDEST_CALLER_START" + "a" * (16_000 - len("OLDEST_CALLER_STARTOLDEST_CALLER_END")) + "OLDEST_CALLER_END"
        state = AgentState(user_message=old_caller)
        await builder.start_turn(old_caller, state)
        items = [agent_item_with_exact_tokens(8_000, marker, author=f"/root/worker{index}")
            for index, marker in enumerate(("OLDEST_MAIL", "MIDDLE_MAIL", "NEWEST_MAIL"))]
        original_items = deepcopy(items)
        source = builder.append_agent_input_messages([{"content": "", "provider_items": items}])
        newest_caller = "LATEST_CALLER_START" + "z" * (8_000 - len("LATEST_CALLER_STARTLATEST_CALLER_END")) + "LATEST_CALLER_END"
        await builder.start_turn(newest_caller, AgentState(user_message=newest_caller))
        for round_index in range(2):
            assert await builder.compact() == "COMBINED_SUMMARY"
            retained = [message for message in builder._history if message.input_origin == "agent"]
            assert [message.provider_items for message in retained] == [[item] for item in original_items[1:]]
            assert all(message.timestamp_ms == source.timestamp_ms and message.content == "" for message in retained)
            users = [message for message in builder._history if message.is_user_input]
            assert users[-1].content == newest_caller and len(users) == 2
            assert users[0].content.startswith("OLDEST_CALLER_START") and users[0].content.endswith("OLDEST_CALLER_END")
            assert "tokens truncated" in users[0].content
            assert sum(builder._estimate_history_message(message) for message in retained + users) <= 20_000
            assert builder._sampled_through_timestamp_ms == 0
            (tmp_path / f"snapshot-{round_index}.json").write_text(json.dumps(builder.export_snapshot(), ensure_ascii=False))
        assert items == original_items and source.provider_items == original_items
        cold = ContextBuilder(llm=adapter)
        cold.load_snapshot(json.loads((tmp_path / "snapshot-1.json").read_text()))
        first_wire = len(requests)
        for current in (builder, cold):
            events = [event async for event in adapter.stream_chat(await current.build(state, allow_time_based_microcompact=False))]
            assert any(event.type == StreamEventType.DONE for event in events)
        for request in requests[first_wire:]:
            wire = json.dumps(request, ensure_ascii=False)
            assert "OLDEST_MAIL" not in wire
            order = [wire.index(marker) for marker in ("OLDEST_CALLER_START", "COMBINED_SUMMARY",
                "MIDDLE_MAIL", "NEWEST_MAIL", "LATEST_CALLER_START")]
            assert order == sorted(order)
        assert len(requests) == 4 and not errors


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
