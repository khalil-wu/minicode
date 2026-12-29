"""Shared swarm coordination tools for parent agents and subagents."""

from __future__ import annotations

import json
from dataclasses import replace
from typing import Any

from backend.agent.runtime import AgentRuntime, SwarmTaskStatus
from backend.agent.agent_identity import AgentPath, coordination_agent_id
from backend.async_cleanup import to_thread_cancel_safe
from backend.permissions.context import ToolExecutionContext
from backend.tools.agent_control_plane import AgentControlPlane
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.subagent_runtime import require_runtime_from_context
from backend.tools.subagent_support import _hook_veto, _run_task_completed_hook

TASK_STATUSES = ("pending", "in_progress", "blocked", "completed", "cancelled")

# Subagent statuses with no live task loop: mail sent to these recipients is
# persisted but never consumed unless the agent is resumed.
_ENDED_SUBAGENT_STATUSES = frozenset(
    {"completed", "partial", "failed", "cancelled", "interrupted"}
)

_HOST_APPROVAL_MESSAGE_TYPES = (
    "plan_approval_request", "plan_approval_response",
    "permission_request", "permission_response",
)


def _feature_flag_enabled(context: ToolExecutionContext | None, flag_name: str) -> bool:
    if context is None:
        return False
    run_ctx = getattr(context, "run_context", None)
    for cfg in (
        getattr(getattr(run_ctx, "model_execution", None), "config", None),
        getattr(getattr(context, "model_execution", None), "config", None),
        getattr(context, "config", None),
    ):
        flags = getattr(cfg, "feature_flags", None)
        if flags is not None and callable(getattr(flags, "enabled", None)):
            return bool(flags.enabled(flag_name, False))
    flags = getattr(context, "feature_flags", None)
    if flags is not None and callable(getattr(flags, "enabled", None)):
        return bool(flags.enabled(flag_name, False))
    return False


def _runtime(context: ToolExecutionContext | None) -> AgentRuntime:
    return require_runtime_from_context(context)


async def _runtime_call(
    runtime: AgentRuntime,
    method_name: str,
    *args: Any,
    **kwargs: Any,
) -> Any:
    """Run synchronous swarm-store work off the shared asyncio loop.

    AgentRuntime intentionally keeps the durable coordination API synchronous.
    The tools are
    async entry points, however, so SQLite busy waits, JSON serialization and
    filesystem-backed transcript reads must not execute inline and pause every
    websocket conversation in the process.
    """

    return await to_thread_cancel_safe(getattr(runtime, method_name), *args, **kwargs)


def _actor_id(context: ToolExecutionContext | None, explicit: Any = None) -> str:
    candidate = str(explicit or "").strip()
    if candidate:
        return candidate
    if context is not None:
        metadata = context.metadata if isinstance(context.metadata, dict) else {}
        actor = coordination_agent_id(metadata)
        if actor:
            return actor
        if context.task_id:
            return context.task_id
    return "main"


def _actor_mailbox_epoch(context: ToolExecutionContext | None) -> int | None:
    if context is None or not isinstance(context.metadata, dict):
        return None
    raw = context.metadata.get("mailbox_epoch")
    if raw is None:
        return None
    try:
        return max(0, int(raw))
    except (TypeError, ValueError):
        return None


async def _emit_swarm_event(
    context: ToolExecutionContext | None,
    *,
    subagent_id: str,
    event: dict[str, Any],
) -> None:
    emit = context.emit_event if context else None
    if emit is None:
        return
    payload = {
        "subagent_id": subagent_id or "swarm",
        "event": event,
    }
    await emit("subagent.event", payload)


def _conversation_id(context: ToolExecutionContext | None) -> str:
    return str(getattr(context, "conversation_id", "") or "").strip()


async def _notify_assignee(
    runtime: AgentRuntime,
    context: ToolExecutionContext | None,
    task: Any,
    assignee: str,
) -> None:
    """Tell a teammate it now owns a task; an idle teammate wakes on this."""
    target = AgentControlPlane(context, runtime=runtime).resolve_message_target(assignee)
    if target is None:
        return
    recipient = target.subagent_id
    record = runtime.get_subagent(recipient)
    if record is None or str(record.status or "") != "running":
        return
    description = str(getattr(task, "description", "") or "").strip()
    body = f"You have been assigned task {task.task_id}: {task.title}"
    if description:
        body += f"\n{description}"
    try:
        await _runtime_call(
            runtime,
            "send_swarm_message",
            sender_id=_actor_id(context),
            recipient_id=recipient,
            content=body,
            conversation_id=_conversation_id(context),
            team_name=str(getattr(task, "team_name", "") or getattr(record, "team_name", "") or ""),
            task_id=str(task.task_id),
            sender_mailbox_epoch=_actor_mailbox_epoch(context),
        )
    except ValueError:
        return


def _task_lines(tasks: list[dict[str, Any]]) -> str:
    if not tasks:
        return "No shared swarm tasks matched."
    lines = [f"{len(tasks)} shared swarm task(s):"]
    for index, task in enumerate(tasks, 1):
        assignee = f" -> {task.get('assignee')}" if task.get("assignee") else ""
        outputs = task.get("outputs") if isinstance(task.get("outputs"), list) else []
        lines.append(
            f"{index}. {task.get('task_id')} [{task.get('status')}] "
            f"{task.get('title')}{assignee} ({len(outputs)} output(s))"
        )
        blocks = task.get("blocks") if isinstance(task.get("blocks"), list) else []
        blocked_by = task.get("blocked_by") if isinstance(task.get("blocked_by"), list) else []
        if blocks or blocked_by:
            lines.append(
                f"   deps: blocks={','.join(map(str, blocks)) or '-'} "
                f"blocked_by={','.join(map(str, blocked_by)) or '-'}"
            )
    return "\n".join(lines)


def _task_user_lines(tasks: list[dict[str, Any]]) -> str:
    """Project task evidence without model-facing routing identities."""
    if not tasks:
        return "No shared swarm tasks matched."
    lines = []
    for task in tasks:
        lines.append(f"[{task['status']}] {task['title']}")
        if task.get("priority"):
            lines.append(f"Priority: {task['priority']}")
        if task.get("description"):
            lines.append(task["description"])
        if task.get("blocked_by"):
            lines.append(f"Waiting for {len(task['blocked_by'])} prerequisite task(s).")
        for output in task.get("outputs", [])[-10:]:
            lines.append(output["content"])
    return "\n".join(lines)


def _team_lines(teams: list[dict[str, Any]]) -> str:
    if not teams:
        return "No swarm teams matched."
    lines = [f"{len(teams)} swarm team(s):"]
    for index, team in enumerate(teams, 1):
        members = team.get("members") if isinstance(team.get("members"), list) else []
        lines.append(
            f"{index}. {team.get('team_name')} ({len(members)} member(s)) "
            f"seq={team.get('seq')}"
        )
        for member in members:
            if not isinstance(member, dict):
                continue
            role = f": {member.get('role')}" if member.get("role") else ""
            agent_type = f" [{member.get('agent_type')}]" if member.get("agent_type") else ""
            lines.append(f"   - {member.get('id')}{role}{agent_type}")
    return "\n".join(lines)


class _AgentCoordinationTool(BaseTool):
    def get_spec(self):
        from backend.tools.contracts import ToolSpec

        required = self.get_schema().parameters.get("required", [])
        return ToolSpec(
            name=self.name,
            capability="agent.coordinate",
            toolset="agent",
            exposure="core",
            required_args=tuple(str(item) for item in required),
        )


class SendMessageTool(_AgentCoordinationTool):
    """Send a coordination message between agents."""

    name = "send_message"
    delivery_mode = "queue_only"
    should_defer = False
    description = (
        "Queue a coordination message for another agent or the parent agent. "
        "An active turn receives it at a message boundary; it does not start an idle or completed agent. "
        "Use followup_task to request another turn. "
        "Use for parent-to-subagent or subagent-to-parent updates that should be visible in the Agents panel. "
        "Plan and permission approvals use the host review flow; this tool cannot send approval protocol messages."
    )
    permission = PermissionLevel.AUTO
    # Read-only delegation restricts workspace/external mutations, not reports
    # to the parent. Mail delivery still has a non-idempotent coordination effect.
    read_only = True
    idempotent = False
    result_kind = "subagent"
    activity_kind = "genericTool"

    def is_concurrency_safe(self, args: dict[str, Any] | None = None) -> bool:
        # Two mailbox sends may carry an ordered handoff even when neither
        # touches the workspace. Preserve the model's call order.
        return False

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "target": {
                        "type": "string",
                        "description": "Target teammate name/agent_type, agent id, subagent id, 'parent', or '*' to broadcast to every running teammate you own (optionally narrowed by team_name).",
                    },
                    "message": {
                        "type": "string",
                        "description": "Concise message to deliver.",
                    },
                    "summary": {
                        "type": "string",
                        "description": "Optional 5-10 word summary shown as a preview in the Agents panel.",
                    },
                    "sender": {
                        "type": "string",
                        "description": "Optional sender id. Defaults to the current run/subagent id.",
                    },
                    "task_id": {
                        "type": "string",
                        "description": "Optional shared swarm task id this message concerns.",
                    },
                    "team_name": {
                        "type": "string",
                        "description": "Optional logical team name.",
                    },
                },
                "required": ["target", "message"],
                "additionalProperties": False,
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        recipient = str(args.get("target") or args.get("recipient") or "").strip()
        native_message = context is not None and "source_agent_message_encrypted" in context.metadata
        encrypted = native_message and context.metadata["source_agent_message_encrypted"]
        message = str(args.get("message") or "")
        if not native_message:
            message = message.strip()
        if not recipient:
            return self._error_result("Missing recipient argument")
        if not message.strip():
            return self._error_result("Missing message argument")
        payload = None
        if not encrypted:
            try:
                payload = json.loads(message)
            except json.JSONDecodeError:
                pass
        if isinstance(payload, dict) and payload.get("type") in _HOST_APPROVAL_MESSAGE_TYPES:
            return self._error_result(
                "Plan and permission approval messages are produced by the host review flow. "
                "Use exit_plan_mode to submit a plan for review and wait for the user decision."
            )

        runtime = _runtime(context)
        control = AgentControlPlane(context, runtime=runtime)
        if control.source_v2 and self.delivery_mode == "trigger_turn" and (
            recipient in {"parent", "team-lead"} or control.normalize_public_tree_path(recipient) == "/root"):
            return self._error_result("Follow-up tasks can't target the root agent")
        if control.actor_is_subagent and control.normalize_public_tree_path(recipient) == "/root":
            recipient = "parent"
        if self.delivery_mode == "trigger_turn" and not control.can_use_operation("followup"):
            return self._error_result("The current agent cannot start a follow-up turn.")
        if recipient in {"*", "all"}:
            if native_message:
                return self._error_result("Recipient is not part of the current task tree")
            recipient = "*"
            if control.actor_is_subagent:
                return self._error_result("Only the leader can broadcast to the whole team")
        elif recipient == "parent":
            if not control.can_message_parent():
                return self._error_result("Parent mailbox is not available to the current task")
        else:
            resolved_target = control.resolve_message_target(
                recipient,
                scope="message",
            )
            if resolved_target is None:
                resolved_target = control.resolve_persisted_message_target(recipient)
            if resolved_target is not None:
                recipient = resolved_target.subagent_id
                if runtime.get_subagent(recipient) is None:
                    runtime.restore_authorized_subagent_mailbox_target(resolved_target.record)
            else:
                # A known-but-out-of-scope record must never be reclassified as
                # an unknown pre-registration id.  That would turn a failed
                # ownership check into cross-tree mailbox access.
                known_record = runtime.get_subagent(recipient)
                if known_record is None:
                    load_persisted = getattr(runtime, "load_persisted_subagent", None)
                    known_record = (
                        load_persisted(recipient) if callable(load_persisted) else None
                    )
                resolve = getattr(runtime, "resolve_subagent_name", None)
                known_name = str(resolve(recipient) if callable(resolve) else "").strip()
                if (known_record is not None or known_name or native_message
                        or not control.can_queue_unknown_message_target(recipient)):
                    error = self._error_result("Recipient is not part of the current task tree")
                    return replace(error, native_tool_output=control.missing_target_output(recipient))
        derived_sender = _actor_id(context)
        explicit_sender = str(args.get("sender") or "").strip()
        sender = _actor_id(context, explicit_sender)
        conversation_id = _conversation_id(context)
        summary = str(args.get("summary") or "").strip()
        if explicit_sender and explicit_sender != derived_sender:
            return self._error_result("Sender must match the current task identity")
        recipient_record = runtime.get_subagent(recipient) if recipient != "*" else None
        if recipient_record is None and recipient != "*":
            load_persisted = getattr(runtime, "load_persisted_subagent", None)
            recipient_record = (
                load_persisted(recipient) if callable(load_persisted) else None
            )
        recipient_ended = bool(
            recipient_record is not None
            and str(recipient_record.status or "") in _ENDED_SUBAGENT_STATUSES
        )
        wake_on_agent_messages = _feature_flag_enabled(context, "wake_on_agent_messages")
        should_trigger_wake = (self.delivery_mode == "trigger_turn") or (wake_on_agent_messages and recipient_record is not None)
        resume_now = recipient_ended and runtime.subagent_execution_is_finished(recipient)
        if recipient_record is not None and should_trigger_wake:
            registry = context.tool_registry if context is not None else None
            if registry is None and context is not None and isinstance(context.metadata, dict):
                registry = context.metadata.pop("_tool_registry", None)
                context.tool_registry = registry
            from backend.tools.registry import get_task_tool_delegate

            task_tool = get_task_tool_delegate(registry)
            bind = getattr(task_tool, "bind_mailbox_resumer", None)
            if not callable(bind) and recipient_ended:
                return self._error_result(
                    f"Recipient {recipient} is stopped and its TaskTool resume runtime is unavailable."
                )
            if callable(bind) and resume_now:
                resume_context = context
                if control.source_v2:
                    root_context = context.run_context.coordination_root_context if control.actor_is_subagent else context
                    if root_context is None:
                        return self._error_result("Root coordination runtime is unavailable for this follow-up")
                    parent_id = recipient_record.parent_run_id if runtime.get_subagent(recipient_record.parent_run_id) is not None else coordination_agent_id(root_context.metadata)
                    resume_context = replace(root_context, emit_event=context.emit_event, tool_call_id=context.tool_call_id,
                        metadata={**root_context.metadata, **{key: context.metadata[key] for key in (
                            "assistant_message_id", "parent_message_id", "conversation_id", "turn_id", "window_instance_id", "window_owner_id") if key in context.metadata},
                            "agent_id": parent_id})
                bind(recipient, resume_context, new_session=True)
        try:
            # A teammate's lifecycle gate matches on the message's team. When
            # the caller addressed a named teammate (``name@team``) and did not
            # pass team_name, take it from the resolved teammate so a shutdown
            # or plan message reaches the mailbox that filters on it.
            team_name = str(args.get("team_name") or "").strip()
            if not team_name and recipient_record is not None:
                team_name = str(getattr(recipient_record, "team_name", "") or "").strip()
            record = await _runtime_call(
                runtime,
                "send_swarm_message",
                sender_id=sender,
                recipient_id=recipient,
                content="" if encrypted else message,
                encrypted_content=message if encrypted else None,
                author_agent_path=control.actor_public_tree_path() if native_message else "",
                recipient_agent_path=("/root" if recipient == "parent" else
                    AgentPath.parse(recipient_record.agent_path).logical_name) if native_message else "",
                conversation_id=conversation_id,
                team_name=team_name,
                task_id=str(args.get("task_id") or "").strip(),
                summary=summary,
                sender_mailbox_epoch=_actor_mailbox_epoch(context),
                delivery_mode=self.delivery_mode,
                notify_parent=not control.source_v2,
            )
        except ValueError as exc:
            return self._error_result(str(exc))
        payload = record.public_dict()
        await _emit_swarm_event(
            context,
            subagent_id=recipient if recipient != "parent" else sender,
            event={"type": "message", "message": payload},
        )

        if resume_now and should_trigger_wake:
            start_error = await runtime.start_subagent_mailbox_turn(recipient, wake_on_any_message=wake_on_agent_messages)
            if start_error:
                return self._error_result(f"Recipient {recipient} could not be resumed: {start_error}")
            if start_error is not None:
                await control.emit_activity("interacted", recipient)
                return ToolResult(
                    content="" if control.source_v2 else (f"Agent {recipient} was stopped ({recipient_record.status}); "
                        "resumed it in the background with the message and preserved transcript."),
                    display_summary=summary or f"Resumed {recipient}",
                    result_kind="subagent", status="running",
                    runtime_metadata={"delivery": "resumed", "sender": sender,
                        "recipient": recipient, "prior_status": recipient_record.status,
                        "message_id": record.message_id},
                )

        if recipient not in {"parent", "*"}:
            await control.emit_activity("interacted", recipient)
        if recipient == "parent":
            delivery = "parent"
        elif recipient == "*":
            delivery = f"broadcast:{len(record.recipient_mailbox_epochs)}"
        elif recipient_record is not None and (
            str(getattr(recipient_record, "teammate_name", "") or "").strip()
            or str(getattr(recipient_record, "team_name", "") or "").strip()
        ):
            delivery = "inbox"
        else:
            delivery = "queued"
        return ToolResult(
            content="" if control.source_v2 else f"Message {record.message_id} sent from {sender} to {recipient}.",
            display_summary=summary or f"Message to {recipient}",
            result_kind="subagent",
            runtime_metadata={
                "delivery": delivery,
                **({"recipient_ids": list(record.recipient_mailbox_epochs)} if recipient == "*" else {}),
                "message_id": str(record.message_id or ""),
                "sender": sender,
                "recipient": recipient,
                "recipient_status": str(
                    getattr(recipient_record, "status", "") or ""
                ),
            },
        )

class SourceSendMessageTool(SendMessageTool):
    async def execute(self, args, context=None):
        result = await super().execute(args, context)
        return replace(result, native_tool_output=result.native_tool_output or result.content)

    def get_schema(self):
        return ToolSchema(name=self.name, description=self.description, parameters={"type": "object", "properties": {
            "target": {"type": "string", "description": "Agent id or canonical task name."},
            "message": {"type": "string", "description": "Message to deliver without starting an idle agent."},
        }, "required": ["target", "message"], "additionalProperties": False})


class FollowupTaskTool(SendMessageTool):
    """Send a task that explicitly starts the recipient's next turn."""

    name = "followup_task"
    delivery_mode = "trigger_turn"
    description = (
        "Send a follow-up task to a target agent. Start a new turn when it is idle or completed; "
        "deliver the task at a message boundary when it is already working. "
        "The same agent identity, history, workspace and execution permissions are retained."
    )

    def get_schema(self) -> ToolSchema:
        return ToolSchema(name=self.name, description=self.description, parameters={
            "type": "object", "properties": {
                "target": {"type": "string", "description": "Target agent id or canonical task name."},
                "message": {"type": "string", "description": "The follow-up task to send."},
            }, "required": ["target", "message"], "additionalProperties": False,
        })

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        result = await super().execute({"recipient": args["target"], "message": args["message"]}, context=context)
        if AgentControlPlane(context).source_v2:
            return replace(result, native_tool_output=result.native_tool_output or result.content)
        return result


class MessageListTool(_AgentCoordinationTool):
    """Read the shared swarm mailbox for an agent or team participant."""

    name = "message_list"
    description = (
        "Read shared swarm mailbox messages. Use participant_id to fetch messages for an agent, "
        "and since_seq to poll only messages newer than the last seen sequence."
    )
    permission = PermissionLevel.AUTO
    read_only = True
    result_kind = "subagent"
    activity_kind = "genericTool"

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "participant_id": {
                        "type": "string",
                        "description": "Optional sender/recipient id to filter mailbox messages.",
                    },
                    "since_seq": {
                        "type": "integer",
                        "description": "Only return messages with seq greater than this high-water value.",
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum messages to return, default 20, max 100.",
                    },
                },
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        runtime = _runtime(context)
        actor_id = _actor_id(context)
        actor_record = runtime.get_subagent(actor_id)
        if actor_record is not None and not runtime.accepts_subagent_incarnation(
            actor_id,
            agent_path=str((context.metadata if context and isinstance(context.metadata, dict) else {}).get("agent_path") or ""),
            mailbox_epoch=_actor_mailbox_epoch(context),
            require_running=True,
        ):
            return self._error_result("Stale subagent incarnation cannot read the current mailbox")
        default_participant = actor_id if actor_record is not None else "parent"
        participant_id = str(args.get("participant_id") or default_participant).strip()
        if actor_record is not None and participant_id != actor_id:
            return self._error_result("Subagents may only read their own mailbox")
        since_seq = int(args.get("since_seq") or 0)
        limit = int(args.get("limit") or 20)
        participant_record = runtime.get_subagent(participant_id)
        mailbox_epoch = (
            int(participant_record.mailbox_epoch or 0)
            if participant_record is not None
            else None
        )
        messages = await _runtime_call(
            runtime,
            "list_swarm_messages",
            participant_id=participant_id,
            conversation_id=_conversation_id(context),
            since_seq=since_seq,
            limit=limit,
            mailbox_epoch=mailbox_epoch,
        )
        if not messages:
            return ToolResult(content="No swarm mailbox messages matched.", result_kind="subagent")
        lines = [f"{len(messages)} swarm mailbox message(s):"]
        for message in messages:
            lines.append(
                f"{message.seq}. {message.sender_id} -> {message.recipient_id}: {message.content}"
                + (f" (task {message.task_id})" if message.task_id else "")
            )
        lines.append(f"High-water: {max(message.seq for message in messages)}")
        return ToolResult(content="\n".join(lines), result_kind="subagent")


class TeamCreateTool(_AgentCoordinationTool):
    name = "team_create"
    description = "Create a new team for coordinating multiple agents."
    permission = PermissionLevel.AUTO
    result_kind = "subagent"
    activity_kind = "genericTool"

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "team_name": {"type": "string", "description": "Name for the new team to create."},
                    "description": {"type": "string", "description": "Team purpose or coordination notes."},
                    "agent_type": {
                        "type": "string",
                        "description": "Optional type/role of the team lead.",
                    },
                },
                "required": ["team_name"],
                "additionalProperties": False,
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        team_name = str(args.get("team_name") or "").strip()
        if not team_name:
            return self._error_result("Missing team_name argument")
        runtime = _runtime(context)
        conversation_id = _conversation_id(context)
        leader_id = _actor_id(context)
        led_teams = await _runtime_call(
            runtime,
            "list_swarm_teams",
            conversation_id=conversation_id,
            limit=100,
        )
        existing_led = led_teams[0] if led_teams else None
        if existing_led is not None:
            return self._error_result(
                f'This conversation already has team "{existing_led.team_name}". A leader can only manage one team at a time. '
                "Use TeamDelete to end the current team before creating a new one."
            )
        lead_agent_id = f"team-lead@{team_name}"
        lead_agent_type = str(args.get("agent_type") or "team-lead").strip() or "team-lead"
        team = await _runtime_call(
            runtime,
            "create_swarm_team",
            team_name=team_name,
            description=str(args.get("description") or "").strip(),
            members=[{
                "id": lead_agent_id,
                "role": "team-lead",
                "agent_type": lead_agent_type,
                "description": "Team lead",
            }],
            conversation_id=conversation_id,
            created_by=leader_id,
        )
        payload = team.to_dict()
        payload.update({
            "team_file_path": str(runtime.swarm_store_path),
            "lead_agent_id": lead_agent_id,
        })
        await _emit_swarm_event(
            context,
            subagent_id=f"team:{team.team_name}",
            event={"type": "team_created", "team": payload},
        )
        return ToolResult(
            content=json.dumps(
                {
                    "team_name": team.team_name,
                    "team_file_path": str(runtime.swarm_store_path),
                    "lead_agent_id": lead_agent_id,
                },
                ensure_ascii=False,
            ),
            display_summary=f"Team created: {team.team_name}",
            result_kind="subagent",
        )


class TeamListTool(_AgentCoordinationTool):
    name = "team_list"
    description = "List named swarm teams and their member role assignments."
    permission = PermissionLevel.AUTO
    read_only = True
    result_kind = "subagent"
    activity_kind = "genericTool"

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "team_name": {"type": "string", "description": "Optional team name filter."},
                    "since_seq": {"type": "integer", "description": "Only return teams with seq greater than this high-water value."},
                    "limit": {"type": "integer", "description": "Maximum teams to return, default 50, max 100."},
                },
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        teams = [
            team.to_dict()
            for team in await _runtime_call(
                _runtime(context),
                "list_swarm_teams",
                conversation_id=_conversation_id(context),
                team_name=str(args.get("team_name") or "").strip(),
                since_seq=int(args.get("since_seq") or 0),
                limit=int(args.get("limit") or 50),
            )
        ]
        return ToolResult(content=_team_lines(teams), result_kind="subagent")


class TeamDeleteTool(_AgentCoordinationTool):
    name = "team_delete"
    description = "Delete a named swarm team. Existing shared tasks and messages remain for audit/history."
    permission = PermissionLevel.AUTO
    result_kind = "subagent"
    activity_kind = "genericTool"

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "team_name": {"type": "string", "description": "Team name to delete."},
                },
                "required": ["team_name"],
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        team_name = str(args.get("team_name") or "").strip()
        if not team_name:
            return self._error_result("Missing team_name argument")
        runtime = _runtime(context)
        running = runtime.running_team_members(
            team_name=team_name,
            conversation_id=_conversation_id(context),
        )
        if running:
            names = ", ".join(
                str(record.teammate_name or record.subagent_id) for record in running
            )
            return self._error_result(
                f"Cannot delete team {team_name} with {len(running)} running member(s): {names}. "
                "Send each one a shutdown_request first "
                '(send_message with message {"type":"shutdown_request","request_id":"<id>","from":"team-lead"}).'
            )
        team = await _runtime_call(
            runtime,
            "delete_swarm_team",
            conversation_id=_conversation_id(context),
            team_name=team_name,
        )
        if team is None:
            return self._error_result(f"Swarm team not found: {team_name}")
        payload = team.to_dict()
        await _emit_swarm_event(
            context,
            subagent_id=f"team:{team.team_name}",
            event={"type": "team_deleted", "team": payload},
        )
        return ToolResult(
            content=f"Deleted swarm team {team.team_name}.",
            display_summary=f"Team deleted: {team.team_name}",
            result_kind="subagent",
        )


class TaskCreateTool(_AgentCoordinationTool):
    name = "task_create"
    description = "Create a shared swarm task that multiple agents can list, claim, update, and attach outputs to."
    permission = PermissionLevel.AUTO
    result_kind = "subagent"

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "Short task title."},
                    "description": {"type": "string", "description": "Detailed task instructions or context."},
                    "assignee": {"type": "string", "description": "Optional agent/subagent id assigned to the task."},
                    "status": {"type": "string", "enum": list(TASK_STATUSES), "description": "Initial task status."},
                    "priority": {"type": "string", "enum": ["low", "normal", "high"], "description": "Task priority."},
                    "team_name": {"type": "string", "description": "Optional logical team name."},
                    "created_by": {"type": "string", "description": "Optional creator id. Defaults to current run/subagent."},
                    "blocks": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Optional task ids that this task blocks.",
                    },
                    "blocked_by": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Optional task ids that must complete before this task can proceed.",
                    },
                },
                "required": ["title"],
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        title = str(args.get("title") or "").strip()
        if not title:
            return self._error_result("Missing title argument")
        derived_actor = _actor_id(context)
        explicit_actor = str(args.get("created_by") or "").strip()
        if explicit_actor and explicit_actor != derived_actor:
            return self._error_result("created_by must match the current task identity")
        raw_status = str(args.get("status") or "pending").strip()
        status: SwarmTaskStatus = raw_status if raw_status in TASK_STATUSES else "pending"  # type: ignore[assignment]
        runtime = _runtime(context)
        task = await _runtime_call(
            runtime,
            "create_swarm_task",
            title=title,
            description=str(args.get("description") or "").strip(),
            assignee=str(args.get("assignee") or "").strip(),
            conversation_id=_conversation_id(context),
            status=status,
            priority=str(args.get("priority") or "normal").strip() or "normal",
            team_name=str(args.get("team_name") or "").strip(),
            created_by=derived_actor,
            blocks=[str(item).strip() for item in args.get("blocks", []) if str(item).strip()] if isinstance(args.get("blocks"), list) else None,
            blocked_by=[str(item).strip() for item in args.get("blocked_by", []) if str(item).strip()] if isinstance(args.get("blocked_by"), list) else None,
        )
        if task.assignee:
            await _notify_assignee(runtime, context, task, task.assignee)
        payload = task.to_dict()
        await _emit_swarm_event(
            context,
            subagent_id=task.assignee or "swarm",
            event={"type": "task_created", "task": payload},
        )
        return ToolResult(
            content=f"Created shared swarm task {task.task_id}: {task.title}",
            content_preview=_task_user_lines([payload]),
            display_summary=f"Task created: {task.title}",
            result_kind="subagent",
        )


class TaskListTool(_AgentCoordinationTool):
    name = "task_list"
    description = "List shared swarm tasks, optionally filtered by assignee, status, or team."
    permission = PermissionLevel.AUTO
    read_only = True
    result_kind = "subagent"

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "assignee": {"type": "string", "description": "Optional assignee filter."},
                    "status": {"type": "string", "enum": list(TASK_STATUSES), "description": "Optional status filter."},
                    "team_name": {"type": "string", "description": "Optional team filter."},
                    "since_seq": {
                        "type": "integer",
                        "description": "Only return tasks with seq greater than this high-water value.",
                    },
                    "limit": {"type": "integer", "description": "Maximum tasks to return, default 50, max 100."},
                },
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        limit = int(args.get("limit") or 50)
        tasks = [
            task.to_dict()
            for task in await _runtime_call(
                _runtime(context),
                "list_swarm_tasks",
                assignee=str(args.get("assignee") or "").strip(),
                status=str(args.get("status") or "").strip(),
                team_name=str(args.get("team_name") or "").strip(),
                conversation_id=_conversation_id(context),
                since_seq=int(args.get("since_seq") or 0),
                limit=limit,
            )
        ]
        return ToolResult(
            content=_task_lines(tasks),
            content_preview=_task_user_lines(tasks),
            result_kind="subagent",
        )


class TaskGetTool(_AgentCoordinationTool):
    name = "task_get"
    description = "Read one shared swarm task, including any attached outputs."
    permission = PermissionLevel.AUTO
    read_only = True
    result_kind = "subagent"

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "task_id": {"type": "string", "description": "Shared swarm task id."},
                },
                "required": ["task_id"],
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        task_id = str(args.get("task_id") or "").strip()
        if not task_id:
            return self._error_result("Missing task_id argument")
        task = await _runtime_call(
            _runtime(context),
            "get_swarm_task",
            task_id,
            conversation_id=_conversation_id(context),
        )
        if task is None:
            return self._error_result(f"Shared swarm task not found: {task_id}")
        data = task.to_dict()
        lines = [
            f"{data['task_id']} [{data['status']}] {data['title']}",
            f"Assignee: {data.get('assignee') or 'unassigned'}",
            f"Priority: {data.get('priority') or 'normal'}",
        ]
        blocks = data.get("blocks") if isinstance(data.get("blocks"), list) else []
        blocked_by = data.get("blocked_by") if isinstance(data.get("blocked_by"), list) else []
        if blocks or blocked_by:
            lines.append(f"Blocks: {', '.join(map(str, blocks)) or '-'}")
            lines.append(f"Blocked by: {', '.join(map(str, blocked_by)) or '-'}")
        if data.get("description"):
            lines.append(f"Description: {data['description']}")
        outputs = data.get("outputs") if isinstance(data.get("outputs"), list) else []
        if outputs:
            lines.append("Outputs:")
            for output in outputs[-10:]:
                lines.append(f"- {output.get('author_id')}: {output.get('content')}")
        return ToolResult(content="\n".join(lines), content_preview=_task_user_lines([data]), result_kind="subagent")


async def _task_completion_error(existing: Any, context: ToolExecutionContext | None) -> ToolResult | None:
    metadata = (
        context.metadata
        if context is not None and isinstance(context.metadata, dict)
        else {}
    )
    teammate_name = str(
        metadata.get("teammate_name")
        or metadata.get("name")
        or _actor_id(context)
    ).strip()
    hook_result = await _run_task_completed_hook(
        (
            context.run_context.hook_manager
            if context is not None and context.run_context is not None
            else None
        ),
        task_id=existing.task_id,
        subject=existing.title,
        description=existing.description,
        teammate_name=teammate_name,
        team_name=existing.team_name,
    )
    blocked, message = _hook_veto(hook_result)
    if blocked:
        return ToolResult(
            content=message,
            is_error=True,
            status="blocked",
            display_summary=f"Task completion blocked: {existing.title}",
            result_kind="subagent",
        )
    return None


class TaskUpdateTool(_AgentCoordinationTool):
    name = "task_update"
    description = "Update a shared swarm task's status, assignee, priority, title, or description."
    permission = PermissionLevel.AUTO
    result_kind = "subagent"

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "task_id": {"type": "string", "description": "Shared swarm task id."},
                    "status": {"type": "string", "enum": list(TASK_STATUSES), "description": "New task status."},
                    "assignee": {"type": "string", "description": "New assignee."},
                    "priority": {"type": "string", "enum": ["low", "normal", "high"], "description": "New priority."},
                    "title": {"type": "string", "description": "New title."},
                    "description": {"type": "string", "description": "New description."},
                    "team_name": {"type": "string", "description": "New team name."},
                    "blocks": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Replace task ids that this task blocks.",
                    },
                    "blocked_by": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Replace task ids that must complete before this task can proceed.",
                    },
                },
                "required": ["task_id"],
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        task_id = str(args.get("task_id") or "").strip()
        if not task_id:
            return self._error_result("Missing task_id argument")
        patch = {
            key: args[key]
            for key in ("status", "assignee", "priority", "title", "description", "team_name", "blocks", "blocked_by")
            if key in args
        }
        if not patch:
            return self._error_result("No task fields provided to update")
        runtime = _runtime(context)
        conversation_id = _conversation_id(context)
        existing = await _runtime_call(
            runtime,
            "get_swarm_task",
            task_id,
            conversation_id=conversation_id,
        )
        if existing is None:
            return self._error_result(f"Shared swarm task not found: {task_id}")
        if patch.get("status") == "completed" and existing.status != "completed":
            completion_error = await _task_completion_error(existing, context)
            if completion_error is not None:
                return completion_error
        task = await _runtime_call(
            runtime,
            "update_swarm_task",
            task_id,
            patch,
            conversation_id=conversation_id,
        )
        if task is None:
            return self._error_result(f"Shared swarm task changed before update: {task_id}")
        new_assignee = str(patch.get("assignee") or "").strip()
        if new_assignee and new_assignee != str(existing.assignee or ""):
            await _notify_assignee(runtime, context, task, new_assignee)
        payload = task.to_dict()
        await _emit_swarm_event(
            context,
            subagent_id=task.assignee or "swarm",
            event={"type": "task_updated", "task": payload},
        )
        return ToolResult(
            content=f"Updated shared swarm task {task.task_id}: {task.status}",
            content_preview=_task_user_lines([payload]),
            display_summary=f"Task updated: {task.title}",
            result_kind="subagent",
        )


class TaskOutputTool(_AgentCoordinationTool):
    name = "task_output"
    description = "Attach an output, finding, or handoff note to a shared swarm task."
    permission = PermissionLevel.AUTO
    result_kind = "subagent"

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "task_id": {"type": "string", "description": "Shared swarm task id."},
                    "content": {"type": "string", "description": "Output or finding to attach."},
                    "author": {"type": "string", "description": "Optional author id. Defaults to current run/subagent."},
                    "status": {
                        "type": "string",
                        "enum": list(TASK_STATUSES),
                        "description": "Optional status to set after attaching output.",
                    },
                },
                "required": ["task_id", "content"],
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        task_id = str(args.get("task_id") or "").strip()
        content = str(args.get("content") or "").strip()
        if not task_id:
            return self._error_result("Missing task_id argument")
        if not content:
            return self._error_result("Missing content argument")
        derived_actor = _actor_id(context)
        explicit_actor = str(args.get("author") or "").strip()
        if explicit_actor and explicit_actor != derived_actor:
            return self._error_result("author must match the current task identity")
        runtime = _runtime(context)
        task = await _runtime_call(
            runtime,
            "append_swarm_task_output",
            task_id,
            author_id=derived_actor,
            content=content,
            conversation_id=_conversation_id(context),
        )
        if task is None:
            return self._error_result(f"Shared swarm task not found: {task_id}")
        output = task.outputs[-1].to_dict()
        raw_status = str(args.get("status") or "").strip()
        if raw_status == "completed" and task.status != "completed":
            completion_error = await _task_completion_error(task, context)
            if completion_error is not None:
                await _emit_swarm_event(
                    context,
                    subagent_id=task.assignee or "swarm",
                    event={"type": "task_output", "task": task.to_dict(), "output": output},
                )
                completion_error.content = f"Output attached to {task.task_id}. {completion_error.content}"
                return completion_error
        if raw_status:
            task = await _runtime_call(
                runtime,
                "update_swarm_task",
                task_id,
                {"status": raw_status},
                conversation_id=_conversation_id(context),
            )
            if task is None:
                return self._error_result(
                    f"Output was attached, but shared swarm task changed before updating its status: {task_id}"
                )
        payload = task.to_dict()
        await _emit_swarm_event(
            context,
            subagent_id=task.assignee or "swarm",
            event={"type": "task_output", "task": payload, "output": output},
        )
        return ToolResult(
            content=f"Attached output to shared swarm task {task.task_id}.",
            content_preview=_task_user_lines([payload]),
            display_summary=f"Task output: {task.title}",
            result_kind="subagent",
        )
