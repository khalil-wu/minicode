from __future__ import annotations

import json
from typing import Any

from backend.permissions.context import ToolExecutionContext
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.contracts import ToolSpec


class RequestUserInputTool(BaseTool):
    """Codex's root-thread, collaboration-mode user-input control tool."""

    name = "request_user_input"
    # Required clarifications are part of the base interaction protocol, not a
    # capability the model should have to discover after it becomes blocked.
    should_defer = False
    search_hint = "clarify ambiguity ask user question preference decision requirement missing detail"
    result_kind = "generic"
    activity_kind = "genericTool"
    display_label = "Ask user"
    permission = PermissionLevel.AUTO
    read_only = True
    idempotent = False
    max_result_chars = None

    def is_concurrency_safe(self, args: dict[str, Any] | None = None) -> bool:
        return False

    def __init__(self, *, default_mode_enabled: bool = False) -> None:
        self.available_modes = ("plan", "default") if default_mode_enabled else ("plan",)
        modes = "Plan or Default mode" if default_mode_enabled else "Plan mode"
        self.description = (
            "Request user input for one to three short questions and wait for the response. "
            f"This tool is only available in {modes}."
        )

    def model_description(self) -> str:
        return self.description

    def model_schema(self) -> ToolSchema:
        return self.get_schema()

    def get_spec(self) -> ToolSpec:
        return ToolSpec(
            name=self.name,
            capability="user.ask",
            toolset="core",
            exposure="direct_model_only",
            required_args=("questions",),
        )

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "questions": {
                        "type": "array",
                        "description": "Questions to show the user. Prefer 1 and do not exceed 3",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": {"type": "string", "description": "Stable identifier for mapping answers (snake_case)."},
                                "header": {"type": "string", "description": "Short header label shown in the UI (12 or fewer chars)."},
                                "question": {"type": "string", "description": "Single-sentence prompt shown to the user."},
                                "options": {
                                    "type": "array",
                                    "description": 'Provide 2-3 mutually exclusive choices. Put the recommended option first and suffix its label with "(Recommended)". Do not include an "Other" option in this list; the client will add a free-form "Other" option automatically.',
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "label": {"type": "string", "description": "User-facing label (1-5 words)."},
                                            "description": {"type": "string", "description": "One short sentence explaining impact/tradeoff if selected."},
                                        },
                                        "required": ["label", "description"],
                                        "additionalProperties": False,
                                    },
                                },
                            },
                            "required": ["id", "header", "question", "options"],
                            "additionalProperties": False,
                        },
                    },
                },
                "required": ["questions"],
                "additionalProperties": False,
            },
            strict=False,
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        return self._error_result(
            "request_user_input requires the host's user input handler. The questions were not shown; do not assume an answer."
        )


class RequestUserInputAsyncTool(BaseTool):
    name = "request_user_input_async"
    description = "Ask the user questions while continuing independent work. Returns immediately; answers arrive as new user input. Options are optional and free-text answers are always allowed. Use only for missing information, preferences, constraints, clarification, or approval."
    should_defer = False
    permission = PermissionLevel.AUTO
    read_only = True
    idempotent = False
    result_kind = "status"
    display_label = "Ask user"

    def get_spec(self):
        return ToolSpec(name=self.name, capability="user.ask", toolset="core", exposure="direct_model_only", required_args=("questions",))

    def get_schema(self):
        return ToolSchema(name=self.name, description=self.description, parameters={"type": "object", "properties": {
            "questions": {"type": "array", "minItems": 1, "items": {"type": "object", "properties": {
                "title": {"type": "string", "minLength": 1},
                "options": {"type": "array", "minItems": 1, "items": {"type": "string", "minLength": 1}},
            }, "required": ["title"], "additionalProperties": False}},
        }, "required": ["questions"], "additionalProperties": False})

    def _model_message(self, policy) -> dict[str, Any]:
        tools = (getattr(policy, "model_messages", None) or {}).get("tools") or {}
        if not isinstance(tools, dict):
            return {}
        entry = tools.get("send_user_message_async") or {}
        return entry if isinstance(entry, dict) else {}

    def model_description_for_policy(self, policy) -> str:
        description = self._model_message(policy).get("description")
        return self.description if description is None else str(description)

    def model_schema_for_policy(self, policy) -> ToolSchema:
        from dataclasses import replace
        import json
        import logging
        from backend.tools.mcp_tools import _catalog_parameter_schema

        schema = self.get_schema()
        raw = self._model_message(policy).get("parameters")
        if raw is not None:
            try:
                parameters = json.loads(raw) if isinstance(raw, str) else raw
                if not isinstance(parameters, dict) or parameters.get("type") != "object":
                    raise ValueError("schema must declare an object type")
                parameters = _catalog_parameter_schema(parameters)
            except (ValueError, TypeError) as error:
                logging.getLogger(__name__).warning(
                    "Invalid catalog tool parameters for %s; using bundled parameters: %s",
                    self.name,
                    error,
                )
            else:
                schema = replace(schema, parameters=parameters)
        return replace(schema, description=self.model_description_for_policy(policy))

    async def execute(self, args, context=None):
        questions = args["questions"]
        if any(not question["title"].strip() or any(not option.strip() for option in question.get("options", [])) for question in questions):
            return self._error_result("Question titles and options must not be blank")
        text = "\n\n".join(question["title"] + "".join(f"\n- {option}" for option in question.get("options", [])) for question in questions)
        return await emit_async_user_message(context, text=text, questions=questions)


class SendMessageToUserAsyncTool(BaseTool):
    name = "send_message_to_user_async"
    description = "Send a user-visible message and continue working. Returns immediately; any user response arrives as new input."
    should_defer = False
    permission = PermissionLevel.AUTO
    read_only = True
    idempotent = False
    result_kind = "status"

    def get_spec(self):
        return ToolSpec(name=self.name, capability="user.reply", toolset="core", exposure="direct_model_only", required_args=("message",))

    def get_schema(self):
        return ToolSchema(name=self.name, description=self.description, parameters={"type": "object", "properties": {
            "message": {"type": "string", "minLength": 1}}, "required": ["message"], "additionalProperties": False})

    async def execute(self, args, context=None):
        return await emit_async_user_message(context, text=args["message"])


async def emit_async_user_message(context, *, text, questions=None):
    if context is None or context.emit_event is None:
        return ToolResult(content="The host cannot deliver this user message", is_error=True)
    item = {"id": f"async:{context.tool_call_id}", "type": "agent_message", "text": text,
        "source": "async", "phase": "final_answer", "delivery": "async", "status": "completed"}
    if questions is not None:
        item["questions"] = questions
    await context.emit_event("item.started", {"tool_call_id": context.tool_call_id, "item": {**item, "text": "", "status": "in_progress"}})
    await context.emit_event("item.completed", {"tool_call_id": context.tool_call_id, "item": item})
    return ToolResult(content=json.dumps({"accepted": True}), result_kind="status")
