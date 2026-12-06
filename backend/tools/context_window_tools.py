"""Feature-gated Codex context tools; new_context only requests a boundary."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from backend.agent.context_window import ContextWindowConfig, NEW_CONTEXT_MESSAGE
from backend.permissions.context import ToolExecutionContext
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.contracts import ToolSpec


def _resolve_tool_message_description(default_description: str, tool_message: Any) -> str:
    if isinstance(tool_message, str) and tool_message.strip():
        return tool_message.strip()
    if isinstance(tool_message, Mapping):
        for key in ("description", "message", "text"):
            val = tool_message.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    elif tool_message is not None:
        for attr in ("description", "message", "text"):
            val = getattr(tool_message, attr, None)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return default_description


class NewContextTool(BaseTool):
    name = "new_context"
    description = "Start a new context window. Does not clear, reset, or otherwise affect environment state."
    should_defer = False
    permission = PermissionLevel.AUTO
    read_only = True
    idempotent = False
    max_result_chars = None
    # These handlers emit no ordinary tool UI item in Codex. The actual
    # window replacement emits a separate ContextCompaction lifecycle.
    projection_visibility = "debug"

    def __init__(
        self,
        config: ContextWindowConfig = ContextWindowConfig(),
        *,
        tool_message: Any = None,
    ) -> None:
        self.config = config
        self.description = _resolve_tool_message_description(self.description, tool_message)

    def get_spec(self) -> ToolSpec:
        return ToolSpec(name=self.name, capability="context.new", exposure="direct_model_only")

    def get_schema(self) -> ToolSchema:
        return ToolSchema(self.name, self.description, {"type": "object", "properties": {}, "additionalProperties": False})

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        run_context = getattr(context, "run_context", None) if context is not None else None
        context_builder = getattr(run_context, "context_builder", None) if run_context is not None else None
        if context_builder is None:
            return ToolResult("Context window builder is unavailable for this turn.", is_error=True)
        if bool(getattr(context_builder, "auto_compaction_disabled", False)):
            return ToolResult("Context resets are disabled for this thread.", is_error=True)
        context_builder.request_new_context_window()
        return ToolResult(NEW_CONTEXT_MESSAGE)


class GetContextRemainingTool(BaseTool):
    name = "get_context_remaining"
    description = "Get the remaining tokens in the current context window."
    should_defer = False
    permission = PermissionLevel.AUTO
    read_only = True
    idempotent = False
    supports_parallel_tool_calls = True
    max_result_chars = None
    projection_visibility = "debug"

    def __init__(self, *, tool_message: Any = None) -> None:
        self.description = _resolve_tool_message_description(self.description, tool_message)

    def get_spec(self) -> ToolSpec:
        return ToolSpec(name=self.name, capability="context.remaining", exposure="core")

    def get_schema(self) -> ToolSchema:
        return ToolSchema(self.name, self.description, {"type": "object", "properties": {}, "additionalProperties": False}, output_schema={
            "type": "object", "properties": {"tokens_left": {
                "anyOf": [{"type": "integer"}, {"type": "null"}],
                "description": "Remaining tokens in the current context window, or null when unavailable.",
            }}, "required": ["tokens_left"], "additionalProperties": False,
        })

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        run_context = getattr(context, "run_context", None) if context is not None else None
        context_builder = getattr(run_context, "context_builder", None) if run_context is not None else None
        if context_builder is None:
            return ToolResult("Context window builder is unavailable for this turn.", is_error=True)
        tokens_left = context_builder.context_window_status()["tokens_left"]
        value = "unknown" if tokens_left is None else str(tokens_left)
        return ToolResult(f"You have {value} tokens left in this context window.", runtime_metadata={"code_mode_result": {"tokens_left": tokens_left}})

