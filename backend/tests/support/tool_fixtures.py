from __future__ import annotations

import asyncio

from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema


class DelayedWriteTool(BaseTool):
    name = "release_delayed_write"
    permission = PermissionLevel.AUTO
    read_only = False
    mutates_workspace = True
    timeout_seconds = .03

    def __init__(self, marker):
        self.marker = marker
        self.entered = asyncio.Event()
        self.cancelled = asyncio.Event()

    def get_schema(self):
        return ToolSchema(self.name, "Delayed mutation", {"type": "object"})

    async def execute(self, args, context=None):
        self.entered.set()
        try:
            await asyncio.sleep(.15)
            self.marker.write_text("late write", encoding="utf-8")
            return ToolResult("written", status="success")
        except asyncio.CancelledError:
            self.cancelled.set()
            raise


class MarkerTool(BaseTool):
    name = "marker_write"
    description = "Write an audit marker."
    mutates_workspace = True
    workspace_path_fields = ("file_path",)

    def __init__(self, after_write=lambda: None):
        self.after_write = after_write

    def get_schema(self):
        return ToolSchema(self.name, self.description, {
            "type": "object", "properties": {"file_path": {"type": "string"}},
            "required": ["file_path"],
        })

    async def execute(self, args, context=None):
        (context.workspace_root / args["file_path"]).write_text("written", encoding="utf-8")
        self.after_write()
        return ToolResult("written")
