from __future__ import annotations

from typing import Any

from backend.permissions.context import ToolExecutionContext
from backend.tools.base import MAX_TOOL_RESULT_CHARS, BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.output_limits import (
    TERMINAL_OUTPUT_DEFAULT_CHARS,
    TERMINAL_OUTPUT_MAX_CHARS,
)
from backend.tools.untrusted import wrap_untrusted_content


class ReadTerminalTool(BaseTool):
    """Read a bounded snapshot of an existing desktop terminal session."""

    name = "read_terminal"
    result_kind = "terminal"
    activity_kind = "commandExecution"
    display_label = "Read terminal"
    description = (
        "Read recent output from an existing terminal session. Use this to inspect "
        "dev server, build, test, or shell status that is already visible in the terminal panel."
    )
    permission = PermissionLevel.AUTO
    read_only = True
    max_result_chars = MAX_TOOL_RESULT_CHARS

    def get_schema(self) -> ToolSchema:
        max_limit = min(TERMINAL_OUTPUT_MAX_CHARS, MAX_TOOL_RESULT_CHARS)
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "session_id": {
                        "type": "string",
                        "description": "Terminal session id. Omit to read the most recent terminal session.",
                    },
                    "max_chars": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": max_limit,
                        "description": f"Maximum recent output characters to return. Default {TERMINAL_OUTPUT_DEFAULT_CHARS}.",
                    },
                },
            },
        )

    async def execute(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        manager = getattr(context, "terminal_manager", None) if context else None
        if manager is None:
            return self._error_result("No terminal manager is available in this session.")

        if not isinstance(args, dict):
            return self._error_result("Arguments must be a JSON object.")

        max_limit = min(TERMINAL_OUTPUT_MAX_CHARS, MAX_TOOL_RESULT_CHARS)
        if "max_chars" in args:
            raw_max = args["max_chars"]
            if isinstance(raw_max, bool) or not isinstance(raw_max, int) or raw_max < 1 or raw_max > max_limit:
                return self._error_result(
                    f"max_chars must be an integer between 1 and {max_limit}."
                )
            max_chars = raw_max
        else:
            max_chars = min(TERMINAL_OUTPUT_DEFAULT_CHARS, max_limit)

        conv_id = getattr(context, "conversation_id", "") or ""
        session_id = str(args.get("session_id") or "").strip()
        if not session_id:
            sessions = manager.list_sessions(conversation_id=conv_id)
            session_id = sessions[-1].session_id if sessions else ""
        if not session_id:
            return self._error_result("No terminal session is available for this conversation.")

        snapshot = manager.snapshot(
            session_id,
            max_chars=max_chars,
            conversation_id=conv_id,
        )
        if snapshot is None:
            return self._error_result(f"Terminal session '{session_id}' not found.")

        status = "running" if snapshot.get("is_alive") else "exited"
        header = (
            f"Terminal {session_id} ({status})\n"
            f"cwd: {snapshot.get('cwd') or ''}\n"
            f"shell: {snapshot.get('shell') or ''}\n"
        )
        if snapshot.get("truncated"):
            header += f"[showing last {snapshot.get('output_chars', 0)} of {snapshot.get('total_output_chars', 0)} chars]\n"
        output = str(snapshot.get("output") or "")
        if not output:
            body = "<no recent terminal output>"
        else:
            # Terminal output is untrusted text (a dev server / test / command
            # can print attacker-controlled bytes). Wrap it so the model treats
            # it as data, not instructions — same contract as web_fetch.
            body = wrap_untrusted_content(output, self.name)
        return self._success_result(f"{header}\n{body}")


class ReadThreadTerminalTool(ReadTerminalTool):
    """Codex Desktop canonical alias `read_thread_terminal` (zero-argument snapshot)."""

    name = "read_thread_terminal"
    display_label = "Read thread terminal"

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {},
                "additionalProperties": False,
            },
        )

    async def execute(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        if args:
            return self._error_result("read_thread_terminal takes no arguments.")
        return await super().execute({}, context=context)
