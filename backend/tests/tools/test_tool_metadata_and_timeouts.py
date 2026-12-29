from __future__ import annotations

import pytest

from backend.agent.tool_runtime import resolve_tool_timeout, tool_is_idempotent, tool_side_effect_kind
from backend.tests.support.tool_fixtures import MarkerTool
from backend.tools.registry import ToolRegistry


def test_metadata_failure_is_not_classified_as_safe_to_retry():
    class BrokenTool(MarkerTool):
        read_only = True

        def get_side_effect_kind(self, args=None):
            raise RuntimeError("broken classifier")

    registry = ToolRegistry()
    registry.register(BrokenTool())
    for classify in (tool_is_idempotent, tool_side_effect_kind):
        with pytest.raises(RuntimeError, match="broken classifier"):
            classify("marker_write", registry, {})


def test_tool_owned_unbounded_timeout_overrides_class_default():
    class Tool(MarkerTool):
        timeout_seconds = 1

        def resolve_timeout(self, args):
            return None

    registry = ToolRegistry()
    registry.register(Tool())
    assert resolve_tool_timeout("marker_write", registry) is None
