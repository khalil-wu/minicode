"""Deferred executor readiness tool: waits for a starting turn environment."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
import json
import logging
from typing import Any

from backend.agent.environment_selection import (
    FailedTurnEnvironment,
    StartingTurnEnvironment,
    TurnEnvironment,
)
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.contracts import ToolSpec

logger = logging.getLogger(__name__)

WAIT_FOR_ENVIRONMENT_TOOL_NAME = "wait_for_environment"
DEFAULT_TOOL_DESCRIPTION = (
    "Wait for a selected execution environment marked as `starting` to become available. "
    "Use this when the current task needs that environment's files, commands, or installed capabilities. "
    "Do not wait if the task can be completed using tools already available, such as connectors. "
    "Waiting may take several minutes and blocks other tool calls. "
    "If startup fails, continue without that environment."
)
DEFAULT_ENVIRONMENT_ID_DESCRIPTION = (
    "The exact environment ID marked as `starting` in `<environment_context>`."
)
MAX_COMBINED_DESCRIPTION_BYTES = 1_024
MAX_SERIALIZED_TOOL_SPEC_BYTES = 1_000
MAX_ERROR_BYTES = 256


@dataclass(frozen=True)
class WaitForEnvironmentToolConfig:
    tool_description: str
    environment_id_description: str


def _truncate_utf8_bytes(text: str, max_bytes: int = MAX_ERROR_BYTES) -> str:
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    return encoded[:max_bytes].decode("utf-8", errors="ignore")


def _environment_failure(environment_id: str, error: str) -> ToolResult:
    reason = _truncate_utf8_bytes(str(error or ""), MAX_ERROR_BYTES)
    return ToolResult(
        f"Environment `{environment_id}` failed to start: {reason}",
        is_error=True,
    )


def _ready_result(environment_id: str) -> ToolResult:
    return ToolResult(
        json.dumps(
            {
                "environment_id": environment_id,
                "status": "ready",
            },
            ensure_ascii=False,
        ),
        is_error=False,
    )


class WaitForEnvironmentTool(BaseTool):
    name = WAIT_FOR_ENVIRONMENT_TOOL_NAME
    description = DEFAULT_TOOL_DESCRIPTION
    requires_execution_environment = False
    mutates_workspace = False
    permission = PermissionLevel.AUTO
    display_label = "Wait for environment"

    def __init__(self, config: WaitForEnvironmentToolConfig | None = None) -> None:
        self.tool_description = DEFAULT_TOOL_DESCRIPTION
        self.environment_id_description = DEFAULT_ENVIRONMENT_ID_DESCRIPTION
        if config is not None:
            combined_bytes = len(config.tool_description.encode("utf-8")) + len(
                config.environment_id_description.encode("utf-8")
            )
            if combined_bytes <= MAX_COMBINED_DESCRIPTION_BYTES:
                self.tool_description = config.tool_description
                self.environment_id_description = config.environment_id_description
                serialized = json.dumps(self.get_schema().to_openai_tool(), ensure_ascii=False).encode("utf-8")
                if len(serialized) > MAX_SERIALIZED_TOOL_SPEC_BYTES:
                    logger.warning(
                        "oversized wait_for_environment tool configuration; falling back to Core defaults"
                    )
                    self.tool_description = DEFAULT_TOOL_DESCRIPTION
                    self.environment_id_description = DEFAULT_ENVIRONMENT_ID_DESCRIPTION
            else:
                logger.warning(
                    "oversized wait_for_environment tool configuration; falling back to Core defaults"
                )
        self.description = self.tool_description

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            self.name,
            self.tool_description,
            {
                "type": "object",
                "properties": {
                    "environment_id": {
                        "type": "string",
                        "description": self.environment_id_description,
                    },
                },
                "required": ["environment_id"],
                "additionalProperties": False,
            },
        )

    def get_spec(self) -> ToolSpec:
        return ToolSpec(
            self.name,
            capability="environment.wait",
            toolset="core",
            required_args=("environment_id",),
        )

    async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
        if not isinstance(args, dict):
            return ToolResult("wait_for_environment requires an object arguments payload", is_error=True)
        unexpected = sorted(set(args.keys()) - {"environment_id"})
        if unexpected:
            return ToolResult(
                f"wait_for_environment received unsupported argument(s): {', '.join(unexpected)}",
                is_error=True,
            )
        raw_id = args.get("environment_id")
        if not isinstance(raw_id, str) or not raw_id.strip():
            return ToolResult("environment_id must be a non-empty string", is_error=True)
        environment_id = raw_id.strip()

        snapshot = getattr(getattr(context, "environment_bindings", None), "snapshot", None)
        if snapshot is not None:
            items = list(snapshot.refresh_readiness().environments)
        elif getattr(context, "turn_environment", None) is not None:
            items = [context.turn_environment]
        else:
            items = []

        target = next(
            (item for item in items if item.selection.environment_id == environment_id),
            None,
        )
        if isinstance(target, TurnEnvironment):
            return _ready_result(environment_id)
        if isinstance(target, FailedTurnEnvironment):
            return _environment_failure(environment_id, target.error)
        if not isinstance(target, StartingTurnEnvironment):
            return ToolResult(
                f"environment `{environment_id}` is neither ready nor starting",
                is_error=True,
            )

        cancel_event = getattr(context, "cancel_event", None) if context is not None else None
        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError("wait_for_environment cancelled")

        wait_task = asyncio.create_task(target.wait_until_ready())
        cancel_task = asyncio.create_task(cancel_event.wait()) if cancel_event is not None else None
        try:
            if cancel_task is not None:
                done, _ = await asyncio.wait(
                    [wait_task, cancel_task],
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if cancel_task in done or (cancel_event is not None and cancel_event.is_set()):
                    raise asyncio.CancelledError("wait_for_environment cancelled")
                wait_task.result()
            else:
                await wait_task
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            return _environment_failure(environment_id, str(exc))
        finally:
            for task in (wait_task, cancel_task):
                if task is not None and not task.done():
                    task.cancel()
            await asyncio.gather(
                *(task for task in (wait_task, cancel_task) if task is not None),
                return_exceptions=True,
            )

        if snapshot is not None:
            refreshed = snapshot.refresh_readiness().environments
            resolved = next(
                (cand for cand in refreshed if cand.selection.environment_id == environment_id),
                None,
            )
            if isinstance(resolved, TurnEnvironment):
                return _ready_result(environment_id)
            if isinstance(resolved, FailedTurnEnvironment):
                return _environment_failure(environment_id, resolved.error)
            if isinstance(resolved, StartingTurnEnvironment):
                return _environment_failure(environment_id, "environment did not become ready")
            return ToolResult(
                f"environment `{environment_id}` is neither ready nor starting",
                is_error=True,
            )

        # Without a snapshot refresh handle, verify resolution completed cleanly (never lie on missing/failed).
        current_env = getattr(context, "turn_environment", None)
        if isinstance(current_env, TurnEnvironment) and current_env.selection.environment_id == environment_id:
            return _ready_result(environment_id)
        if isinstance(current_env, FailedTurnEnvironment) and current_env.selection.environment_id == environment_id:
            return _environment_failure(environment_id, current_env.error)
        resolution = getattr(target, "resolution", None)
        if resolution is not None and resolution.done() and not resolution.cancelled() and resolution.exception() is None:
            return _ready_result(environment_id)
        return ToolResult(
            f"environment `{environment_id}` is neither ready nor starting",
            is_error=True,
        )
