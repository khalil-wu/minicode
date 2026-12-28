"""Mailbox receipts retain their resolved recipients in saved assistant turns."""
from __future__ import annotations

import time

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.agent.tool_events import tool_call_start_event
from backend.agent.tool_execution import store_result
from backend.agent.turn_state import AgentTurnState
from backend.conversations.repository import ConversationRepository
from backend.llm.base import ToolCallEvent
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.swarm_tools import FollowupTaskTool, SendMessageTool, SourceSendMessageTool


def _assert_recipient_records(message, *, call, recipient_id, recipient_ids):
    blocks = [block["record"] for block in message["blocks"] if block["type"] == "tool_call"]
    assert len(blocks) == len(message["tool_calls"]) == 1
    for record in [*blocks, *message["tool_calls"]]:
        assert record["id"] == call.id
        assert record["name"] == call.name
        assert record["args"] == call.arguments
        assert record["status"] == "success"
        assert record.get("recipientId") == recipient_id
        assert record.get("recipientIds", []) == recipient_ids


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["send_message", "followup_task", "broadcast"])
async def test_actual_mailbox_receipt_survives_turn_snapshot_save_and_cold_load(tmp_path, operation):
    runtime = AgentRuntime(
        metrics_file=tmp_path / "metrics.jsonl",
        swarm_store_dir=tmp_path / "swarm",
        enable_lease_heartbeat=False,
    )
    try:
        runtime.start_run(run_id="recipient-root", conversation_id="recipient-owner")
        child = runtime.start_subagent(
            subagent_id="recipient-worker",
            parent_run_id="recipient-root",
            agent_type="default",
            agent_path_segment="review",
        )
        recipient_id, recipient_ids = child.subagent_id, []
        metadata = {"run_id": "recipient-root", "source_agent_message_encrypted": False}
        target, tool = "/root/review", SourceSendMessageTool()
        if operation == "followup_task":
            tool = FollowupTaskTool()
        elif operation == "broadcast":
            sibling = runtime.start_subagent(
                subagent_id="recipient-sibling",
                parent_run_id="recipient-root",
                agent_type="default",
                agent_path_segment="sibling",
            )
            recipient_id, recipient_ids = None, [child.subagent_id, sibling.subagent_id]
            metadata = {"run_id": "recipient-root"}
            target, tool = "*", SendMessageTool()
        context = ToolExecutionContext(
            permission=PermissionContext(mode="bypass"),
            workspace_root=tmp_path,
            conversation_id="recipient-owner",
            metadata=metadata,
            run_context=RunContext(
                agent_runtime=runtime,
                multi_agent_version="v1" if operation == "broadcast" else "v2",
            ),
        )
        call = ToolCallEvent(
            id="recipient-call",
            name=tool.name,
            arguments={"target": target, "message": "Retain the actual recipient receipt."},
        )
        builder = ContextBuilder(conversation_id="recipient-owner", workspace_root=tmp_path)
        builder.append_assistant_tool_calls([call])
        state = AgentState(user_message="Send the task")
        turn = AgentTurnState(now_ms=lambda: 1000)
        turn.record_tool_call(tool_call_start_event(
            call, started_epoch=time.time(), iteration_id="iter:1", turn_id="recipient-turn",
        ).data)

        receipt = await tool.execute(call.arguments, context)
        assert not receipt.is_error, receipt.content
        event = store_result(
            call, receipt, builder, state, iteration_id="iter:1",
            turn_id="recipient-turn", tool_ctx=context,
        )
        assert event.data.get("recipient_id") == recipient_id
        assert event.data.get("recipient_ids", []) == recipient_ids
        accepted = runtime.list_swarm_messages(conversation_id="recipient-owner")
        assert len(accepted) == 1
        assert accepted[0].recipient_id == (recipient_id or "*")
        assert accepted[0].delivery_mode == tool.delivery_mode
        turn.record_tool_result(event.data)
        if recipient_ids:
            event.data["recipient_ids"].clear()

        snapshot = turn.finalize(terminal_status="completed")
        message = {
            "id": "recipient-assistant",
            "role": "assistant",
            "content": snapshot.content,
            "terminal_status": "completed",
            "blocks": snapshot.blocks,
            "tool_calls": snapshot.tool_calls,
        }
        expected = {"call": call, "recipient_id": recipient_id, "recipient_ids": recipient_ids}
        _assert_recipient_records(message, **expected)

        storage = tmp_path / "conversations"
        repository = ConversationRepository(base_dir=storage)
        conversation = repository.create_conversation(title="Recipient receipt")
        conversation.transcript.append(message)
        saved = repository.save_conversation(conversation)
        _assert_recipient_records(saved.transcript[0], **expected)

        cold_repository = ConversationRepository(base_dir=storage)
        restored = cold_repository.get_conversation(conversation.id)
        assert restored is not None
        _assert_recipient_records(restored.transcript[0], **expected)
    finally:
        await runtime.aclose(release_lease=True)
