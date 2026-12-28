from __future__ import annotations

import asyncio

import pytest

from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.tool_registry_factory import build_tool_registry
from backend.tools.sleep_tool import SleepTool
from backend.tools.toolsets import ToolsetPolicy


def test_sleep_waits_briefly() -> None:
    events = []
    async def emit(kind, payload):
        events.append((kind, payload))
    context = ToolExecutionContext(permission=PermissionContext(), tool_call_id="sleep-1", emit_event=emit)
    result = asyncio.run(SleepTool().execute({"duration_ms": 1}, context=context))

    assert result.is_error is False
    assert "Wall time:" in result.content
    assert "Sleep completed." in result.content
    assert result.result_kind == "status"
    assert [kind for kind, _ in events] == ["item.started", "item.completed"]
    assert events[0][1]["item"] == {"type": "sleep", "id": "sleep-1", "duration_ms": 1}


def test_sleep_is_cancel_aware() -> None:
    cancel_event = asyncio.Event()
    cancel_event.set()
    context = ToolExecutionContext(
        permission=PermissionContext(),
        cancel_event=cancel_event,
    )

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(SleepTool().execute({"duration_ms": 5000}, context=context))


@pytest.mark.asyncio
async def test_cancelled_sleep_has_no_completed_item():
    # Codex handlers/sleep.rs emits completion after awaiting the timer or
    # input notification. Cancelling the handler drops that future entirely.
    started, stop = asyncio.Event(), asyncio.Event()
    events = []

    async def emit(kind, payload):
        events.append((kind, payload))
        started.set()

    context = ToolExecutionContext(permission=PermissionContext(), tool_call_id="waiting",
        cancel_event=stop, emit_event=emit)
    task = asyncio.create_task(SleepTool().execute({"duration_ms": 30_000}, context=context))
    await asyncio.wait_for(started.wait(), 2)
    stop.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 2)
    assert [kind for kind, _ in events] == ["item.started"]


@pytest.mark.parametrize("supports_search_tool", [False, True])
def test_sleep_exposure_follows_selected_model_search_capability(tmp_path, supports_search_tool) -> None:
    config = AppConfig(llm=LLMSettings(api_key="fixture"), config_layer_stack=ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"),
        {"features": {"sleep_tool": {"mode": "always_on"}}}),)))
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=config)

    assert registry.get_tool("clock__sleep") is not None
    policy = ToolsetPolicy(supports_search_tool=supports_search_tool)
    names = {schema["function"]["name"] for schema in registry.get_schemas(toolset_policy=policy)}
    assert "clock__sleep" in names
    view = registry.get_schema_view("clock__sleep", toolset_policy=policy)
    assert view.exposure == "direct_model_only" and view.direct
