"""Source V2 tool contracts backed by MiniCode's shared agent control plane."""
from __future__ import annotations

import asyncio
import json
import time
from dataclasses import replace
from typing import Any

from backend.agents.source_roles import source_agent_options
from backend.agent.runtime_records import source_agent_status_value
from backend.async_cleanup import to_thread_cancel_safe
from backend.llm.responses_input import agent_message_response_item
from backend.tools.agent_control_plane import AgentControlPlane, CHILD_AGENT_OPTIONS_METADATA_KEY, normalize_agent_fork_turns
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.contracts import ToolSpec
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY

MULTI_AGENT_V1_NAMESPACE = "multi_agent_v1"
MULTI_AGENT_V1_NAMESPACE_DESCRIPTION = "Tools for spawning and managing sub-agents."

AGENT_STATUS_OUTPUT_SCHEMA: dict[str, Any] = {
    "oneOf": [
        {
            "type": "string",
            "enum": ["pending_init", "running", "interrupted", "shutdown", "not_found"],
        },
        {
            "type": "object",
            "properties": {"completed": {"type": ["string", "null"]}},
            "required": ["completed"],
            "additionalProperties": False,
        },
        {
            "type": "object",
            "properties": {"errored": {"type": "string"}},
            "required": ["errored"],
            "additionalProperties": False,
        },
    ]
}

COLLAB_INPUT_ITEMS_SCHEMA: dict[str, Any] = {
    "type": "array",
    "description": "Structured input items. Use this to pass explicit mentions (for example app:// connector paths).",
    "items": {
        "type": "object",
        "properties": {
            "type": {
                "type": "string",
                "description": "Input item type: text, image, local_image, audio, local_audio, skill, or mention.",
            },
            "text": {"type": "string", "description": "Text content when type is text."},
            "image_url": {"type": "string", "description": "Image URL when type is image."},
            "audio_url": {"type": "string", "description": "Audio data URL when type is audio."},
            "path": {
                "type": "string",
                "description": "Path when type is local_image/local_audio/skill, or structured mention target such as app://<connector-id> or plugin://<plugin-name>@<marketplace-name> when type is mention.",
            },
            "name": {"type": "string", "description": "Display name when type is skill or mention."},
        },
        "additionalProperties": False,
    },
}

_ALLOWED_COLLAB_ITEM_TYPES = frozenset(
    {"text", "image", "local_image", "audio", "local_audio", "skill", "mention"}
)
_ENDED_SUBAGENT_STATUSES = frozenset(
    {"completed", "partial", "failed", "cancelled", "interrupted"}
)


def _parse_collab_input(
    message: Any,
    items: Any,
) -> tuple[str, list[dict[str, Any]] | None]:
    """Codex parse_collab_input parity: mutually exclusive message vs structured items."""
    has_message = message is not None
    has_items = items is not None
    if has_message and has_items:
        raise ValueError("Provide either message or items, not both")
    if not has_message and not has_items:
        raise ValueError("Provide either message or items")
    if has_message:
        if not isinstance(message, str) or not message.strip():
            raise ValueError("message must be a non-empty string")
        return message, None
    if not isinstance(items, list) or not items:
        raise ValueError("items must be a non-empty list")
    normalized: list[dict[str, Any]] = []
    preview_parts: list[str] = []
    for index, raw_item in enumerate(items):
        if not isinstance(raw_item, dict):
            raise ValueError(f"items[{index}] must be an object")
        item_type = str(raw_item.get("type") or "").strip().lower()
        if item_type not in _ALLOWED_COLLAB_ITEM_TYPES:
            raise ValueError(
                f"items[{index}].type must be one of: {', '.join(sorted(_ALLOWED_COLLAB_ITEM_TYPES))}"
            )
        normalized.append(dict(raw_item))
        if item_type == "text":
            text = str(raw_item.get("text") or "")
            if not text.strip():
                raise ValueError(f"items[{index}].text must be a non-empty string")
            preview_parts.append(text)
        elif item_type == "image":
            url = str(raw_item.get("image_url") or "").strip()
            if not url:
                raise ValueError(f"items[{index}].image_url is required")
            preview_parts.append(f"[image: {url}]")
        elif item_type == "local_image":
            path = str(raw_item.get("path") or "").strip()
            if not path:
                raise ValueError(f"items[{index}].path is required")
            preview_parts.append(f"[local_image: {path}]")
        elif item_type == "audio":
            url = str(raw_item.get("audio_url") or "").strip()
            if not url:
                raise ValueError(f"items[{index}].audio_url is required")
            preview_parts.append("[audio]")
        elif item_type == "local_audio":
            path = str(raw_item.get("path") or "").strip()
            if not path:
                raise ValueError(f"items[{index}].path is required")
            preview_parts.append(f"[local_audio: {path}]")
        elif item_type == "skill":
            name = str(raw_item.get("name") or "").strip()
            path = str(raw_item.get("path") or "").strip()
            if not path and not name:
                raise ValueError(f"items[{index}] requires name or path")
            preview_parts.append(f"[skill: {name or path}]")
        elif item_type == "mention":
            name = str(raw_item.get("name") or "").strip()
            path = str(raw_item.get("path") or "").strip()
            if not path:
                raise ValueError(f"items[{index}].path is required")
            preview_parts.append(f"@{name} ({path})" if name else f"@{path}")
    preview = "\n".join(part for part in preview_parts if part.strip()).strip()
    if not preview:
        raise ValueError("items produced empty input")
    return preview, normalized


def source_agent_status(record, control):
    status = record["status"]
    if status in {"pending", "running", "cancelled", "interrupted"}:
        return source_agent_status_value(status)
    agent_id = record.get("subagent_id")
    snapshot = control.subagent_snapshot(agent_id, include_result=True) if agent_id else None
    result = snapshot.get("result", {}) if snapshot is not None else {}
    error = result.get("error") or record.get("error") or ""
    if status == "failed" and not error:
        error = record.get("summary") or ""
    return source_agent_status_value(status, content=result.get("content") or "", error=error,
        terminal_reason=result.get("terminal_reason") or record.get("terminal_reason") or "")


def _awaiting_resumed_input(control, agent_id):
    # The next send_input starts a fresh mailbox turn. Until it starts, the
    # completed task and result still belong to the incarnation before close.
    record = control.runtime.get_subagent(agent_id)
    return bool(
        record and record.is_idle and record.resume_config.get("closed") is False
        and control.runtime.is_subagent_session_closed(agent_id)
    )


async def wait_for_coordination(context, *, timeout_seconds: float, agent_ids=()):
    control = AgentControlPlane(context, source_v2=True)
    cursor = control.activity_cursor()
    queue = context.run_context.turn_input_queue
    queue_cursor = queue.activity_cursor() if queue is not None else 0
    # Source V2 waits for input activity; legacy targeted status waits finish
    # only when one of their selected agents reaches a terminal status.
    if not agent_ids:
        if queue is not None and queue.pending_count():
            return {"kind": "steer"}
        if queue is not None and queue.has_message_board_notifications():
            return {"kind": "message"}
        if await to_thread_cancel_safe(control.runtime.has_pending_agent_input,
            agent_id=control.actor_id, conversation_id=control.conversation_id):
            return {"kind": "message"}
    current = [sid for sid in agent_ids if not _awaiting_resumed_input(control, sid)]
    if any((control.subagent_snapshot(sid, include_result=False) or {}).get("status") not in {"pending", "running"}
           for sid in current):
        return {"kind": "completed"}
    async def incoming_activity():
        after_seq = cursor
        deadline = time.monotonic() + timeout_seconds
        while time.monotonic() < deadline:
            event = await control.wait_for_activity(list(agent_ids), after_seq=after_seq,
                timeout_seconds=deadline - time.monotonic(),
                kinds=("completed",) if agent_ids else ("message", "completed"))
            if event is None:
                return None
            after_seq = event["seq"]
            root_delivery = not control.actor_is_subagent and any(
                (record := control.runtime.get_run(recipient)) is not None and record.conversation_id == control.conversation_id
                for recipient in event.get("recipient_ids", ()))
            if event["kind"] == "completed" and not agent_ids:
                completed = [control.runtime.get_subagent(agent_id) for agent_id in event.get("agent_ids", ())]
                if not any(record is not None and (record.parent_run_id == control.actor_id or
                    (not control.actor_is_subagent and control.runtime.get_subagent(record.parent_run_id) is None))
                    for record in completed):
                    continue
            if event["kind"] != "message" or not event.get("recipient_ids") or control.actor_id in event["recipient_ids"] or root_delivery:
                return event
        return None
    waiters = {asyncio.create_task(incoming_activity()): "agent"}
    if current:
        waiters[asyncio.create_task(control.wait_for_any(current, timeout_seconds=timeout_seconds))] = "completion"
    if queue is not None and not agent_ids:
        waiters[asyncio.create_task(queue.wait_for_activity(after_seq=queue_cursor, timeout=timeout_seconds))] = "input"
    if context.cancel_event is not None:
        waiters[asyncio.create_task(context.cancel_event.wait())] = "cancel"
    try:
        done, _ = await asyncio.wait(waiters, timeout=timeout_seconds, return_when=asyncio.FIRST_COMPLETED)
        for waiter in done:
            outcome = waiter.result()
            if outcome:
                if waiters[waiter] == "cancel":
                    raise asyncio.CancelledError
                if waiters[waiter] == "input":
                    return {"kind": "steer" if queue.pending_count() else "message"}
                return outcome if waiters[waiter] == "agent" else {"kind": "completed" if waiters[waiter] == "completion" else waiters[waiter]}
        return None
    finally:
        for waiter in waiters:
            if not waiter.done():
                waiter.cancel()
        await asyncio.gather(*waiters, return_exceptions=True)


async def _begin_collaboration_item(context, receivers, *, previous=None):
    # A streaming call is not an admitted agent operation. Notify the desktop
    # only after argument validation and resolution in the current task tree.
    if not getattr(getattr(context, "run_context", None), "app_server_message_phases", False):
        return
    if context.emit_event and context.tool_call_id:
        await context.emit_event("item.started", {
            "item": {"type": "collabAgentToolCall", "id": context.tool_call_id, "receiverThreadIds": receivers},
            "previous_status": previous,
        })


class CollaborationTool(BaseTool):
    should_defer = False
    permission = PermissionLevel.AUTO
    read_only = True
    idempotent = False
    result_kind = "subagent"
    activity_kind = "genericTool"
    timeout_seconds = None

    def get_spec(self):
        return ToolSpec(name=self.name, capability="agent.coordinate", toolset="agent", exposure="core")

    def _error_result(self, message):
        result = super()._error_result(message)
        return replace(result, native_tool_output=result.content)


class SpawnAgentTool(CollaborationTool):
    name = "spawn_agent"
    description = "Start a child agent and return its identity immediately. Full parent history is inherited by default; use fork_turns=none for independent context."
    display_label = "Start subagent"

    def __init__(self, task_tool):
        self.task_tool = task_tool

    def get_spec(self):
        return ToolSpec(name=self.name, capability="agent.delegate", toolset="agent", exposure="core",
            required_args=("message", "task_name"))

    def get_schema(self):
        task = self.task_tool.get_schema().parameters["properties"]
        return ToolSchema(name=self.name, description=self.description, parameters={"type": "object",
            "properties": {"message": {"type": "string", "description": "Complete task instructions."},
                "task_name": {"type": "string", "description": "Canonical child task name."},
                "fork_turns": {"type": "string", "description": "Parent history to inherit: all (default), none, or a positive integer string of recent turns."},
                **{name: task[name] for name in ("agent_type", "model", "reasoning_effort")}},
            "required": ["task_name", "message"], "additionalProperties": False})

    async def execute(self, args, context=None):
        from backend.agent.side_conversation import is_side_chat_context

        if is_side_chat_context(context):
            return self._error_result(
                "Sub-agents are not allowed in a side conversation. Ask the user to switch to the main thread."
            )
        task_name = args["task_name"]
        try:
            AgentControlPlane._validate_agent_name(task_name)
        except ValueError as exc:
            return self._error_result(str(exc))
        fork = normalize_agent_fork_turns(args.get("fork_turns"), default="all")
        child_context = context
        prompt = args["message"]
        if "source_agent_message_encrypted" in context.metadata:
            if not prompt.strip():
                return self._error_result("Missing message argument")
            author = AgentControlPlane(context, source_v2=True).actor_public_tree_path()
            encrypted = context.metadata["source_agent_message_encrypted"]
            item = agent_message_response_item(author=author, recipient=f"{author}/{task_name}",
                content="" if encrypted else prompt, encrypted_content=prompt if encrypted else None,
                trigger_turn=True)
            child_context = replace(context, metadata={**context.metadata, CHILD_AGENT_OPTIONS_METADATA_KEY: {
                **context.metadata.get(CHILD_AGENT_OPTIONS_METADATA_KEY, {}),
                "agent_input_messages": [{"content": "", "provider_items": [item]}],
            }})
            prompt = ""
        result = await self.task_tool.execute({"description": task_name, "prompt": prompt,
            "task_name": task_name, "fork_turns": fork, "run_in_background": True,
            **{name: args[name] for name in ("agent_type", "model", "reasoning_effort") if name in args}}, child_context)
        control = AgentControlPlane(context, source_v2=True)
        if result.is_error:
            receipt = result.runtime_metadata.get("effort_error") or result.content
            if result.runtime_metadata.get("duplicate_agent_path"):
                path = control.normalize_public_tree_path(task_name, strict=True)
                receipt = f"agent path `{path}` already exists"
            return replace(result, native_tool_output=receipt)
        agent_id = result.runtime_metadata["subagent_id"]
        output = {"task_name": control.public_tree_path(agent_id)}
        await control.emit_activity("started", agent_id, public_path=output["task_name"])
        policy = context.metadata.get(ACTIVE_TOOLSET_POLICY_METADATA_KEY)
        options = policy.coordination_options if policy is not None else None
        if options is not None and not options["hide_spawn_agent_metadata"]:
            output["nickname"] = control.runtime.get_subagent(agent_id).nickname
        body = json.dumps(output)
        return replace(
            result,
            content=body,
            native_tool_output=body,
            runtime_metadata={**result.runtime_metadata, "code_mode_result": output},
        )


class ListAgentsTool(CollaborationTool):
    name = "list_agents"
    description = "List agents in this task tree, optionally filtered by canonical task-path prefix."
    display_label = "Check agents"

    def get_schema(self):
        return ToolSchema(name=self.name, description=self.description, parameters={"type": "object",
            "properties": {"path_prefix": {"type": "string"}}, "additionalProperties": False})

    async def execute(self, args, context=None):
        control = AgentControlPlane(context, source_v2=True)
        if not control.can_use_operation("observe"):
            return self._error_result("Current agent cannot inspect this task tree")
        prefix = args.get("path_prefix")
        if prefix is not None:
            try:
                prefix = control.normalize_public_tree_path(prefix, strict=True)
            except ValueError as exc:
                return self._error_result(str(exc))
        records = control.select_agents(scope="tree", live_only=True)
        paths = control.public_tree_paths()
        agents = [{"agent_name": paths[record["subagent_id"]], "agent_status": source_agent_status(record, control)}
            for record in sorted(records, key=lambda record: paths[record["subagent_id"]])
            if prefix is None or prefix == "/root" or paths[record["subagent_id"]] == prefix
            or paths[record["subagent_id"]].startswith(prefix + "/")]
        if prefix is None or prefix == "/root":
            root = control.root_tree_record()
            if root is not None:
                agents.insert(0, {"agent_name": "/root", "agent_status": source_agent_status(root, control)})
        payload = {"agents": agents}
        body = json.dumps(payload)
        return ToolResult(
            content=body,
            native_tool_output=body,
            result_kind="subagent",
            runtime_metadata={"code_mode_result": payload},
        )


class WaitAgentTool(CollaborationTool):
    name = "wait_agent"
    description = "Wait for agent mailbox activity or completion. New user input ends the wait early without consuming that input."
    display_label = "Wait for agents"

    def __init__(self, config, *, options: dict[str, Any] | None = None):
        self._config = config
        self.options = dict(options) if isinstance(options, dict) else source_agent_options(config)

    def refresh_options(
        self,
        options: dict[str, Any] | None = None,
        *,
        config=None,
        model: str | None = None,
        definition=None,
        version: str | None = None,
    ) -> dict[str, Any]:
        if config is not None:
            self._config = config
        if isinstance(options, dict):
            self.options = dict(options)
        else:
            self.options = source_agent_options(
                self._config,
                model=model,
                definition=definition,
                version=version,
            )
        return self.options

    def _effective_options(self, context=None) -> dict[str, Any]:
        if context is not None and context.model_execution is not None:
            execution = context.model_execution
            version = (
                context.run_context.multi_agent_version
                if context.run_context is not None and context.run_context.multi_agent_version
                else None
            )
            return source_agent_options(
                execution.config,
                model=execution.model,
                definition=execution.model_info,
                version=version,
            )
        return self.options

    def get_schema(self):
        return ToolSchema(name=self.name, description=self.description, parameters={"type": "object",
            "properties": {"timeout_ms": {"type": "number", "description":
                f"Timeout in milliseconds. Defaults to {self.options['default_wait_timeout_ms']}, "
                f"min {self.options['min_wait_timeout_ms']}, max {self.options['max_wait_timeout_ms']}."}},
            "additionalProperties": False})

    async def execute(self, args, context=None):
        control = AgentControlPlane(context, source_v2=True)
        if not control.can_use_operation("wait"):
            return self._error_result("Current agent cannot wait on this task tree")
        options = self._effective_options(context)
        raw_timeout = args.get("timeout_ms")
        requested = options["default_wait_timeout_ms"] if raw_timeout is None else raw_timeout
        if isinstance(requested, bool) or not isinstance(requested, (int, float)):
            return self._error_result("timeout_ms must be a number or null")
        if requested > options["max_wait_timeout_ms"]:
            return self._error_result(f"timeout_ms must be at most {options['max_wait_timeout_ms']}")
        timeout = max(requested, options["min_wait_timeout_ms"])
        await _begin_collaboration_item(context, [])
        outcome = await wait_for_coordination(context, timeout_seconds=timeout / 1000)
        message = "Wait timed out." if outcome is None else "Wait interrupted by new input." if outcome["kind"] == "steer" else "Wait completed."
        if requested < timeout:
            message += f"\n\nRequested timeout of {requested}ms was clamped to the minimum of {timeout}ms."
        payload = {"message": message, "timed_out": outcome is None}
        body = json.dumps(payload)
        return ToolResult(
            content=body,
            native_tool_output=body,
            result_kind="subagent",
            runtime_metadata={"code_mode_result": payload},
        )


class InterruptAgentTool(CollaborationTool):
    name = "interrupt_agent"
    description = "Interrupt another agent and return its previous status. The agent remains addressable for follow-up tasks."
    display_label = "Interrupt agent"

    def get_schema(self):
        return ToolSchema(name=self.name, description=self.description, parameters={"type": "object",
            "properties": {"target": {"type": "string"}}, "required": ["target"], "additionalProperties": False})

    async def execute(self, args, context=None):
        control = AgentControlPlane(context, source_v2=True)
        if not control.can_use_operation("interrupt"):
            return self._error_result("Current agent cannot interrupt this task")
        if control.normalize_public_tree_path(args["target"]) == "/root":
            return self._error_result("root is not a spawned agent")
        target = control.resolve_target(args["target"], scope="tree")
        if target is None:
            error = self._error_result("Agent is not part of the current task tree")
            return replace(error, native_tool_output=control.missing_target_output(args["target"]) or error.content)
        if target.subagent_id == control.actor_id:
            return self._error_result("An agent cannot interrupt itself; return the result to its parent")
        previous_status = source_agent_status(target.record, control)
        outcome = control.interrupt(target, reason="interrupted")
        await control.emit_activity("interrupted", target.subagent_id)
        payload = {"previous_status": previous_status}
        body = json.dumps(payload)
        return ToolResult(content=body, native_tool_output=body, result_kind="subagent",
            runtime_metadata={
                "recipient_id": target.subagent_id,
                "previous_status": outcome.previous_status,
                "code_mode_result": payload,
            })


class CloseAgentTool(CollaborationTool):
    name = "close_agent"
    description = (
        "Close an agent and any open descendants when they are no longer needed, and return "
        "the target agent's previous status before shutdown was requested. Completed agents "
        "remain open and count toward the concurrency limit until closed."
    )
    display_label = "Close agent"

    def get_spec(self):
        return ToolSpec(
            name=self.name,
            capability="agent.coordinate",
            toolset="agent",
            exposure="core",
            required_args=("target",),
            namespace=MULTI_AGENT_V1_NAMESPACE,
        )

    def get_schema(self):
        return ToolSchema(
            name=self.name,
            description=self.description,
            namespace=MULTI_AGENT_V1_NAMESPACE,
            namespace_description=MULTI_AGENT_V1_NAMESPACE_DESCRIPTION,
            namespace_tool_name="close_agent",
            parameters={
                "type": "object",
                "properties": {
                    "target": {
                        "type": "string",
                        "description": "Agent id to close (from spawn_agent or task).",
                    },
                },
                "required": ["target"],
                "additionalProperties": False,
            },
            output_schema={
                "type": "object",
                "properties": {
                    "previous_status": {
                        "description": "The agent status observed before shutdown was requested.",
                        "allOf": [AGENT_STATUS_OUTPUT_SCHEMA],
                    },
                },
                "required": ["previous_status"],
                "additionalProperties": False,
            },
        )

    @staticmethod
    def _collect_subtree_ids(control: AgentControlPlane, root_id: str) -> list[str]:
        visible = control.select_agents(scope="tree")
        children_by_parent: dict[str, list[str]] = {}
        for item in visible:
            sid = str(item.get("subagent_id") or "").strip()
            pid = str(item.get("parent_run_id") or "").strip()
            if sid and pid:
                children_by_parent.setdefault(pid, []).append(sid)
        ordered: list[str] = []
        stack = [root_id]
        seen: set[str] = set()
        while stack:
            current = stack.pop()
            if current in seen:
                continue
            seen.add(current)
            ordered.append(current)
            stack.extend(children_by_parent.get(current, ()))
        return ordered

    async def execute(self, args, context=None):
        control = AgentControlPlane(context, source_v2=False)
        if not control.can_use_operation("interrupt"):
            return self._error_result("Current agent cannot close subagents in this task tree")
        raw_target = str(args.get("target") or args.get("id") or "").strip()
        if not raw_target:
            return self._error_result("target is required")
        target = control.resolve_target(raw_target, scope="tree")
        if target is None:
            return self._error_result(f"Agent not found in current task tree: {raw_target}")
        if target.subagent_id == control.actor_id:
            return self._error_result("An agent cannot close itself")
        previous_status = source_agent_status(target.record, control)
        await _begin_collaboration_item(context, [target.subagent_id])
        subtree_ids = self._collect_subtree_ids(control, target.subagent_id)
        closed_ids: list[str] = []
        runtime = control.runtime
        # Close descendants before the target itself (cascade shutdown, reclaiming slots).
        for sid in reversed(subtree_ids):
            try:
                runtime.cancel_subagent_task(sid, reason="closed")
            except Exception:
                pass
            try:
                await runtime.close_subagent_session(sid, reason="closed")
            except Exception:
                pass
            try:
                runtime.release_subagent_slot(sid)
            except Exception:
                pass
            sub = runtime.get_subagent(sid)
            if sub is not None:
                sub.status = "cancelled"
                if sub.completed_at is None:
                    import time
                    sub.completed_at = int(time.time() * 1000)
                sub.resume_config["closed"] = True
            closed_ids.append(sid)
        payload = {"previous_status": previous_status}
        body = json.dumps(payload)
        return ToolResult(
            content=body,
            native_tool_output=body,
            result_kind="subagent",
            runtime_metadata={
                "recipient_id": target.subagent_id,
                "previous_status": previous_status,
                "closed_ids": closed_ids,
                "code_mode_result": payload,
            },
        )


class ResumeAgentTool(CollaborationTool):
    name = "resume_agent"
    description = "Resume a previously closed agent by id so it can receive send_input and wait_agent calls."
    display_label = "Resume agent"

    def get_spec(self):
        return ToolSpec(
            name=self.name,
            capability="agent.coordinate",
            toolset="agent",
            exposure="core",
            required_args=("id",),
            namespace=MULTI_AGENT_V1_NAMESPACE,
        )

    def get_schema(self):
        return ToolSchema(
            name=self.name,
            description=self.description,
            namespace=MULTI_AGENT_V1_NAMESPACE,
            namespace_description=MULTI_AGENT_V1_NAMESPACE_DESCRIPTION,
            namespace_tool_name="resume_agent",
            parameters={
                "type": "object",
                "properties": {
                    "id": {
                        "type": "string",
                        "description": "Agent id to resume.",
                    },
                },
                "required": ["id"],
                "additionalProperties": False,
            },
            output_schema={
                "type": "object",
                "properties": {"status": AGENT_STATUS_OUTPUT_SCHEMA},
                "required": ["status"],
                "additionalProperties": False,
            },
        )

    async def execute(self, args, context=None):
        control = AgentControlPlane(context, source_v2=False)
        if not control.can_use_operation("spawn") and not control.can_use_operation("followup"):
            return self._error_result("Current agent cannot resume subagents")
        raw_id = str(args.get("id") or "").strip()
        if not raw_id:
            return self._error_result("id is required")
        runtime = control.runtime
        sub = runtime.get_subagent(raw_id) or runtime.load_persisted_subagent(raw_id)
        if sub is None:
            return self._error_result(f"Agent not found: {raw_id}")
        conv_id = str((sub.resume_config or {}).get("conversation_id") or "").strip()
        if control.conversation_id and conv_id and conv_id != control.conversation_id:
            return self._error_result(f"Agent does not belong to this conversation: {raw_id}")
        await _begin_collaboration_item(context, [raw_id])
        # Re-open the closed agent in runtime registry so subsequent send_input / followup_task reuse its context.
        if runtime.get_subagent(raw_id) is None and hasattr(runtime, "_subagents"):
            runtime._subagents[raw_id] = sub
        if sub.resume_config.get("closed") or runtime.is_subagent_session_closed(raw_id):
            sub.resume_config["closed"] = False
            sub.is_idle = True
            status = "pending_init"
        else:
            status = source_agent_status(sub.to_dict(), control)
        payload = {"status": status}
        body = json.dumps(payload)
        return ToolResult(
            content=body,
            native_tool_output=body,
            result_kind="subagent",
            runtime_metadata={
                "recipient_id": raw_id,
                "status": status,
                "code_mode_result": payload,
            },
        )


class SpawnAgentV1Tool(CollaborationTool):
    """Multi-Agent V1 namespaced spawn_agent (`multi_agent_v1:spawn_agent`)."""

    name = "multi_agent_v1__spawn_agent"
    description = (
        "Spawn a sub-agent for a well-scoped task. "
        "Returns the spawned agent id plus the user-facing nickname when available."
    )
    display_label = "Start subagent"

    def __init__(self, task_tool):
        self.task_tool = task_tool

    def get_spec(self):
        return ToolSpec(
            name=self.name,
            capability="agent.delegate",
            toolset="agent",
            exposure="core",
            namespace=MULTI_AGENT_V1_NAMESPACE,
        )

    def get_schema(self):
        task = self.task_tool.get_schema().parameters["properties"]
        return ToolSchema(
            name=self.name,
            description=self.description,
            namespace=MULTI_AGENT_V1_NAMESPACE,
            namespace_description=MULTI_AGENT_V1_NAMESPACE_DESCRIPTION,
            namespace_tool_name="spawn_agent",
            parameters={
                "type": "object",
                "properties": {
                    "message": {
                        "type": "string",
                        "description": "Initial plain-text task for the new agent. Use either message or items.",
                    },
                    "items": COLLAB_INPUT_ITEMS_SCHEMA,
                    "fork_context": {
                        "type": "boolean",
                        "description": "True forks the current thread history into the new agent; false or omitted starts with only the initial prompt.",
                    },
                    **{name: task[name] for name in ("agent_type", "model", "reasoning_effort") if name in task},
                },
                "additionalProperties": False,
            },
            output_schema={
                "type": "object",
                "properties": {
                    "agent_id": {
                        "type": "string",
                        "description": "Thread identifier for the spawned agent.",
                    },
                    "nickname": {
                        "type": ["string", "null"],
                        "description": "User-facing nickname for the spawned agent when available.",
                    },
                },
                "required": ["agent_id", "nickname"],
                "additionalProperties": False,
            },
        )

    async def execute(self, args, context=None):
        from backend.agent.side_conversation import is_side_chat_context

        if is_side_chat_context(context):
            return self._error_result(
                "Sub-agents are not allowed in a side conversation. Ask the user to switch to the main thread."
            )
        try:
            prompt, _items = _parse_collab_input(args.get("message"), args.get("items"))
        except ValueError as exc:
            return self._error_result(str(exc))
        fork_turns = "all" if bool(args.get("fork_context", False)) else "none"
        description = prompt.splitlines()[0][:80] if prompt else "Subagent task"
        result = await self.task_tool.execute(
            {
                "description": description,
                "prompt": prompt,
                "fork_turns": fork_turns,
                "run_in_background": True,
                **{name: args[name] for name in ("agent_type", "model", "reasoning_effort") if name in args},
            },
            context,
        )
        if result.is_error:
            return replace(result, native_tool_output=result.content)
        agent_id = str(result.runtime_metadata.get("subagent_id") or "")
        control = AgentControlPlane(context, source_v2=False)
        sub = control.runtime.get_subagent(agent_id) if agent_id else None
        nickname = getattr(sub, "nickname", None) if sub is not None else None
        payload = {"agent_id": agent_id, "nickname": nickname}
        body = json.dumps(payload)
        return replace(
            result,
            content=body,
            native_tool_output=body,
            runtime_metadata={**result.runtime_metadata, "code_mode_result": payload},
        )


class SendInputTool(CollaborationTool):
    """Multi-Agent V1 `multi_agent_v1:send_input` (Codex send_input.rs 1:1 parity)."""

    name = "send_input"
    description = (
        "Send a message to an existing agent. Use interrupt=true to redirect work immediately. "
        "You should reuse the agent by send_input if you believe your assigned task is highly "
        "dependent on the context of a previous task."
    )
    display_label = "Send input to agent"

    def get_spec(self):
        return ToolSpec(
            name=self.name,
            capability="agent.coordinate",
            toolset="agent",
            exposure="core",
            required_args=("target",),
            namespace=MULTI_AGENT_V1_NAMESPACE,
        )

    def get_schema(self):
        return ToolSchema(
            name=self.name,
            description=self.description,
            namespace=MULTI_AGENT_V1_NAMESPACE,
            namespace_description=MULTI_AGENT_V1_NAMESPACE_DESCRIPTION,
            namespace_tool_name="send_input",
            parameters={
                "type": "object",
                "properties": {
                    "target": {
                        "type": "string",
                        "description": "Agent id to message (from spawn_agent).",
                    },
                    "message": {
                        "type": "string",
                        "description": "Legacy plain-text message to send to the agent. Use either message or items.",
                    },
                    "items": COLLAB_INPUT_ITEMS_SCHEMA,
                    "interrupt": {
                        "type": "boolean",
                        "description": "True interrupts the current task and handles this message immediately; false or omitted queues it.",
                    },
                },
                "required": ["target"],
                "additionalProperties": False,
            },
            output_schema={
                "type": "object",
                "properties": {
                    "submission_id": {
                        "type": "string",
                        "description": "Identifier for the queued input submission.",
                    },
                },
                "required": ["submission_id"],
                "additionalProperties": False,
            },
        )

    async def execute(self, args, context=None):
        raw_target = str(args.get("target") or args.get("id") or "").strip()
        if not raw_target:
            return self._error_result("target is required")
        try:
            prompt, _items = _parse_collab_input(args.get("message"), args.get("items"))
        except ValueError as exc:
            return self._error_result(str(exc))

        control = AgentControlPlane(context, source_v2=False)
        if not control.can_use_operation("followup") and not control.can_use_operation("message"):
            return self._error_result("Current agent cannot send input to subagents")
        if control.normalize_public_tree_path(raw_target) == "/root":
            return self._error_result("root is not a spawned agent")

        runtime = control.runtime
        resolved_target = control.resolve_target(raw_target, scope="tree")
        if resolved_target is None:
            resolved_target = control.resolve_persisted_message_target(raw_target)

        sub = None
        if resolved_target is not None:
            recipient_id = resolved_target.subagent_id
            sub = runtime.get_subagent(recipient_id)
            if sub is None and hasattr(runtime, "restore_authorized_subagent_mailbox_target"):
                runtime.restore_authorized_subagent_mailbox_target(resolved_target.record)
                sub = runtime.get_subagent(recipient_id)
        else:
            candidate = runtime.get_subagent(raw_target)
            if candidate is None:
                load_persisted = getattr(runtime, "load_persisted_subagent", None)
                candidate = load_persisted(raw_target) if callable(load_persisted) else None
            if candidate is None:
                return self._error_result(f"Agent not found in current task tree: {raw_target}")
            conv_id = str((getattr(candidate, "resume_config", None) or {}).get("conversation_id") or "").strip()
            if control.conversation_id and conv_id and conv_id != control.conversation_id:
                return self._error_result(f"Agent does not belong to this conversation: {raw_target}")
            recipient_id = str(getattr(candidate, "subagent_id", "") or raw_target)
            if runtime.get_subagent(recipient_id) is None and hasattr(runtime, "_subagents"):
                runtime._subagents[recipient_id] = candidate
            sub = candidate

        if recipient_id == control.actor_id:
            return self._error_result("An agent cannot send_input to itself")

        if sub is None:
            load_persisted = getattr(runtime, "load_persisted_subagent", None)
            sub = load_persisted(recipient_id) if callable(load_persisted) else None
            if sub is not None and runtime.get_subagent(recipient_id) is None and hasattr(runtime, "_subagents"):
                runtime._subagents[recipient_id] = sub

        if sub is not None and isinstance(getattr(sub, "resume_config", None), dict):
            if sub.resume_config.get("closed"):
                sub.resume_config["closed"] = False

        if getattr(getattr(context, "run_context", None), "app_server_message_phases", False):
            snap = control.subagent_snapshot(recipient_id, include_result=True)
            previous = source_agent_status(snap, control) if snap else None
            if _awaiting_resumed_input(control, recipient_id):
                previous = "pending_init"
            await _begin_collaboration_item(context, [recipient_id], previous=previous)
        interrupted = False
        if bool(args.get("interrupt", False)):
            if resolved_target is not None:
                control.interrupt(resolved_target, reason="interrupted")
            else:
                runtime.cancel_subagent_task(recipient_id, reason="interrupted")
            interrupted = True
            sub = runtime.get_subagent(recipient_id) or sub

        recipient_ended = bool(
            sub is not None and str(getattr(sub, "status", "") or "") in _ENDED_SUBAGENT_STATUSES
        )
        resume_now = recipient_ended and runtime.subagent_execution_is_finished(recipient_id)
        resumer_bound = False
        if sub is not None and resume_now:
            registry = getattr(context, "tool_registry", None) if context is not None else None
            if registry is None and context is not None and isinstance(context.metadata, dict):
                registry = context.metadata.get("_tool_registry")
            from backend.tools.registry import get_task_tool_delegate

            task_tool = get_task_tool_delegate(registry)
            bind = getattr(task_tool, "bind_mailbox_resumer", None)
            if callable(bind):
                bind(recipient_id, context, new_session=True)
                resumer_bound = True

        sender_mailbox_epoch = None
        if context is not None and isinstance(context.metadata, dict) and context.metadata.get("mailbox_epoch") is not None:
            try:
                sender_mailbox_epoch = max(0, int(context.metadata["mailbox_epoch"]))
            except (TypeError, ValueError):
                sender_mailbox_epoch = None

        try:
            record = await to_thread_cancel_safe(
                runtime.send_swarm_message,
                sender_id=control.actor_id,
                recipient_id=recipient_id,
                content=prompt,
                conversation_id=control.conversation_id,
                team_name=str(getattr(sub, "team_name", "") or "").strip() if sub is not None else "",
                sender_mailbox_epoch=sender_mailbox_epoch,
                delivery_mode="trigger_turn",
                notify_parent=True,
            )
        except ValueError as exc:
            return self._error_result(str(exc))

        emit = getattr(context, "emit_event", None) if context is not None else None
        if emit is not None:
            await emit(
                "subagent.event",
                {
                    "subagent_id": recipient_id,
                    "event": {"type": "message", "message": record.public_dict()},
                },
            )

        if resume_now and resumer_bound:
            start_error = await runtime.start_subagent_mailbox_turn(recipient_id)
            if start_error:
                return self._error_result(f"Recipient {recipient_id} could not be resumed: {start_error}")

        submission_id = str(record.message_id or "")
        payload = {"submission_id": submission_id}
        body = json.dumps(payload)
        return ToolResult(
            content=body,
            native_tool_output=body,
            result_kind="subagent",
            runtime_metadata={
                "recipient_id": recipient_id,
                "submission_id": submission_id,
                "interrupted": interrupted,
                "code_mode_result": payload,
            },
        )


class WaitAgentV1Tool(CollaborationTool):
    """Multi-Agent V1 namespaced targeted wait_agent (`multi_agent_v1:wait_agent`)."""

    name = "multi_agent_v1__wait_agent"
    description = (
        "Wait for agents to reach a final status. Completed statuses may include the agent's final message. "
        "Returns empty status when timed out."
    )
    display_label = "Wait for agents"

    def __init__(self, config, *, options: dict[str, Any] | None = None):
        self._config = config
        self.options = dict(options) if isinstance(options, dict) else source_agent_options(config)

    def refresh_options(
        self,
        options: dict[str, Any] | None = None,
        *,
        config=None,
        model: str | None = None,
        definition=None,
        version: str | None = None,
    ) -> dict[str, Any]:
        if config is not None:
            self._config = config
        if isinstance(options, dict):
            self.options = dict(options)
        else:
            self.options = source_agent_options(
                self._config, model=model, definition=definition, version=version
            )
        return self.options

    def get_spec(self):
        return ToolSpec(
            name=self.name,
            capability="agent.coordinate",
            toolset="agent",
            exposure="core",
            required_args=("targets",),
            namespace=MULTI_AGENT_V1_NAMESPACE,
        )

    def get_schema(self):
        return ToolSchema(
            name=self.name,
            description=self.description,
            namespace=MULTI_AGENT_V1_NAMESPACE,
            namespace_description=MULTI_AGENT_V1_NAMESPACE_DESCRIPTION,
            namespace_tool_name="wait_agent",
            parameters={
                "type": "object",
                "properties": {
                    "targets": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Agent ids to wait on. Pass multiple ids to wait for whichever finishes first.",
                    },
                    "timeout_ms": {
                        "type": "number",
                        "description": (
                            f"Optional timeout in milliseconds. Defaults to {self.options['default_wait_timeout_ms']}, "
                            f"min {self.options['min_wait_timeout_ms']}, max {self.options['max_wait_timeout_ms']}."
                        ),
                    },
                },
                "required": ["targets"],
                "additionalProperties": False,
            },
            output_schema={
                "type": "object",
                "properties": {
                    "status": {
                        "type": "object",
                        "description": "Final statuses keyed by agent id.",
                        "additionalProperties": AGENT_STATUS_OUTPUT_SCHEMA,
                    },
                    "timed_out": {
                        "type": "boolean",
                        "description": "Whether the wait call returned due to timeout before any agent reached a final status.",
                    },
                },
                "required": ["status", "timed_out"],
                "additionalProperties": False,
            },
        )

    async def execute(self, args, context=None):
        control = AgentControlPlane(context, source_v2=False)
        if not control.can_use_operation("wait"):
            return self._error_result("Current agent cannot wait on this task tree")
        raw_targets = args.get("targets") if args.get("targets") is not None else args.get("ids")
        if not isinstance(raw_targets, list) or not raw_targets or any(
            not isinstance(item, str) or not item.strip() for item in raw_targets
        ):
            return self._error_result("targets must be a non-empty list of agent ids")
        resolved_ids: list[str] = []
        visible_ids: list[str] = []
        for raw_target in raw_targets:
            target = control.resolve_target(raw_target.strip(), scope="tree")
            resolved_ids.append(target.subagent_id if target is not None else raw_target.strip())
            if target is not None:
                visible_ids.append(target.subagent_id)

        options = self.options
        raw_timeout = args.get("timeout_ms")
        requested = options["default_wait_timeout_ms"] if raw_timeout is None else raw_timeout
        if isinstance(requested, bool) or not isinstance(requested, (int, float)):
            return self._error_result("timeout_ms must be a number or null")
        if requested > options["max_wait_timeout_ms"]:
            return self._error_result(f"timeout_ms must be at most {options['max_wait_timeout_ms']}")
        timeout = max(requested, options["min_wait_timeout_ms"])

        await _begin_collaboration_item(context, visible_ids)
        # An unresolved id is already a terminal not_found response. Never use
        # it for a snapshot lookup outside the caller's authorized tree.
        outcome = None
        if len(visible_ids) == len(resolved_ids):
            outcome = await wait_for_coordination(context, timeout_seconds=timeout / 1000, agent_ids=visible_ids)
        visible = set(visible_ids)
        statuses: dict[str, Any] = {}
        for agent_id in resolved_ids:
            if agent_id not in visible:
                statuses[agent_id] = "not_found"
                continue
            if _awaiting_resumed_input(control, agent_id):
                continue
            snap = control.subagent_snapshot(agent_id, include_result=True)
            if snap is None:
                statuses[agent_id] = "not_found"
            elif snap.get("status") not in {"pending", "running"}:
                statuses[agent_id] = source_agent_status(snap, control)
        payload = {"status": statuses, "timed_out": outcome is None and not statuses}
        body = json.dumps(payload)
        return ToolResult(
            content=body,
            native_tool_output=body,
            result_kind="subagent",
            runtime_metadata={"code_mode_result": payload},
        )
