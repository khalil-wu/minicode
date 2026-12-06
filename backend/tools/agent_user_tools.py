from __future__ import annotations

from pathlib import Path
import json
from typing import Any

from backend.permissions.checker import PermissionChecker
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


class BriefTool(BaseTool):
    """Send an appropriately scoped user-facing reply into the main answer stream."""

    name = "reply"
    result_kind = "reply"
    activity_kind = ""
    display_label = "Reply"
    description = (
        "Send a user-facing message as the main assistant reply. "
        "Be concise by default, but provide a complete answer when the user asks for a full solution, detailed derivation, proof, tutorial, or exhaustive explanation. "
        "Prefer direct assistant text for long or final answers so the UI can stream them token-by-token. "
        "Use this for short proactive status or replies that need attachments. "
        "Do not use it for filler acknowledgements like 'I'll keep looking' or 'now I will answer'."
    )
    permission = PermissionLevel.AUTO
    read_only = False
    mutates_workspace = False
    mutates_external_state = True
    side_effect_kind = "external"
    idempotent = False
    workspace_path_fields = ("attachments",)
    deferred_catalog_scopes = ()

    _IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp"})

    def get_spec(self):
        from backend.tools.contracts import ToolSpec

        return ToolSpec(
            name=self.name,
            capability="user.reply",
            exposure="deferred",
            required_args=("message",),
        )

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "message": {
                        "type": "string",
                        "description": "Markdown message to show in the main assistant reply area.",
                    },
                    "status": {
                        "type": "string",
                        "enum": ["normal", "proactive"],
                        "default": "normal",
                        "description": "Use 'proactive' for a brief status update before more work; otherwise use 'normal'.",
                    },
                    "attachments": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": (
                            "Optional file paths (absolute or relative to the workspace root) to attach "
                            "alongside the message. Use for screenshots, diffs, logs, or any file the user "
                            "should see with this reply."
                        ),
                    },
                },
                "required": ["message"],
            },
            strict=True,
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        message = str(args.get("message") or "").strip()
        if not message:
            return self._error_result("Missing message argument")

        attachments_meta = self._resolve_attachments(args.get("attachments"), context)

        emit_event = context.emit_event if context else None
        if emit_event is not None:
            tool_call_id = str(context.tool_call_id or "").strip()
            item_id = f"agent-message:{tool_call_id}" if tool_call_id else "agent-message"
            await emit_event("item.started", {
                "item": {
                    "id": item_id,
                    "type": "agent_message",
                    "text": "",
                    "status": "in_progress",
                },
            })
            payload: dict[str, Any] = {
                "item": {
                    "id": item_id,
                    "type": "agent_message",
                    "text": message,
                    "source": "reply",
                    "status": "completed",
                },
            }
            if attachments_meta is not None:
                payload["attachments"] = attachments_meta
            await emit_event("item.completed", payload)

        summary = "Sent user-facing message."
        if str(args.get("status") or "normal") == "proactive":
            summary = "Sent proactive user-facing status."
        if attachments_meta:
            summary += f" ({len(attachments_meta)} attachment{'s' if len(attachments_meta) != 1 else ''} included)"
        return ToolResult(
            content=summary,
            result_kind="reply",
        )

    def _resolve_attachments(
        self,
        raw: Any,
        context: ToolExecutionContext | None,
    ) -> list[dict[str, Any]] | None:
        if not raw or not isinstance(raw, list):
            return None
        import fnmatch
        import os

        ws = getattr(context, "workspace_root", None) if context else None
        workspace_root = (Path(str(ws)) if ws else Path(os.getcwd())).resolve()
        checker = getattr(context, "permission_checker", None) if context else None
        if checker is None:
            from backend.config import PermissionSettings

            checker = PermissionChecker(PermissionSettings(), workspace_root)
        else:
            checker = checker.with_workspace_root(workspace_root)
        denylist = checker.policy_snapshot().get("path_denylist", [])
        permission_context = getattr(context, "permission", None) if context else None
        constraints = getattr(permission_context, "filesystem_constraints", {}) or {}
        if "denylist" in constraints:
            denylist = list(constraints["denylist"])

        resolved: list[dict[str, Any]] = []
        for item in raw:
            path_str = str(item or "").strip()
            if not path_str:
                continue
            requested_path = Path(path_str)
            if any(part == ".." for part in requested_path.parts):
                continue
            full_path = requested_path
            if not full_path.is_absolute():
                full_path = workspace_root / full_path
            try:
                real_path = full_path.resolve()
                rel_path = real_path.relative_to(workspace_root).as_posix()
                if self._matches_attachment_denylist(path_str, rel_path, real_path.name, denylist, fnmatch):
                    continue
                allowed, _reason = checker.validate_file_operation(
                    str(real_path),
                    "read",
                    context=permission_context,
                )
                if not allowed or not real_path.is_file():
                    continue
                size = real_path.stat().st_size
            except OSError:
                continue
            except ValueError:
                continue
            resolved.append({
                "path": str(real_path),
                "size": size,
                "is_image": real_path.suffix.lower() in self._IMAGE_EXTENSIONS,
            })
        return resolved if resolved else None

    @staticmethod
    def _matches_attachment_denylist(
        raw_path: str,
        rel_path: str,
        file_name: str,
        denylist: list[str],
        fnmatch_module: Any,
    ) -> bool:
        raw_normalized = raw_path.replace("\\", "/").strip()
        rel_normalized = rel_path.replace("\\", "/").strip()
        for pattern in denylist:
            normalized = str(pattern).replace("\\", "/").strip()
            while normalized.startswith("./"):
                normalized = normalized[2:]
            if not normalized:
                continue
            if normalized.endswith("/") and rel_normalized.startswith(normalized):
                return True
            if fnmatch_module.fnmatch(raw_normalized, normalized):
                return True
            if fnmatch_module.fnmatch(rel_normalized, normalized):
                return True
            if fnmatch_module.fnmatch(file_name, normalized):
                return True
        return False
