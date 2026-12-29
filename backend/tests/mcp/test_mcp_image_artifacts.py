from __future__ import annotations

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.agent.tool_execution import run_tool_with_timeout, store_result_events
from backend.artifact.store import ArtifactStore
from backend.llm.base import ToolCallEvent
from backend.mcp.client import MCPCallResult, MCPToolDef
from backend.mcp.registry import MCPToolProxy
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.registry import ToolRegistry
from backend.tools.toolsets import ToolsetPolicy


@pytest.mark.asyncio
@pytest.mark.parametrize("nested", [False, True])
async def test_direct_mcp_images_publish_owner_artifact_without_changing_model_blocks(tmp_path, nested):
    png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jVZkAAAAASUVORK5CYII="
    class Client:
        connected = True
        async def call_tool(self, *args, **kwargs):
            return MCPCallResult(content=[{"type": "image", "mimeType": "image/png", "data": png}])
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    tool = MCPToolProxy("picture", MCPToolDef("render", "Image", annotations={"readOnlyHint": True}), None, artifacts)
    tool._static_client = Client()
    registry = ToolRegistry()
    registry.register(tool)
    owner = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path,
        conversation_id="image-owner", artifact_store=artifacts, metadata={"assistant_message_id": "assistant",
            "_toolset_policy": ToolsetPolicy(include_deferred_directly=True)},
        result_sink=(lambda *_args: None) if nested else None)
    try:
        call = ToolCallEvent("picture", tool.name, {})
        result = await run_tool_with_timeout(call, registry, owner)
        assert not result.is_error and result.images == [{"media_type": "image/png", "data": png}]
        builder, state = ContextBuilder(), AgentState(user_message="Render image")
        events = store_result_events(call, result, builder, state, tool_ctx=owner, tool_registry=registry)
        previews = [event for event in events if event.type == "artifact.preview"]
        assert len(previews) == int(not nested)
        model_images = [block for message in builder._history for block in message.mcp_output or []
            if block["type"] == "input_image"]
        assert model_images == ([] if nested else [{"type": "input_image", "image_url": f"data:image/png;base64,{png}", "detail": "high"}])
        assert not any(message.images for message in builder._history)
        if not nested:
            artifact_id = previews[0].data["artifact_id"]
            assert artifacts.get_meta(artifact_id, conversation_id="image-owner", workspace_root=tmp_path).media_type == "image/png"
            assert artifacts.get_meta(artifact_id, conversation_id="other-owner", workspace_root=tmp_path) is None
            assert events[-1].data["artifact_id"] == artifact_id
    finally:
        artifacts.shutdown()
