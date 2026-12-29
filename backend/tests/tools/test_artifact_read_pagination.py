from __future__ import annotations

import asyncio

import pytest

from backend.artifact.store import ArtifactStore
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.agent_artifact_tools import ReadArtifactTool


@pytest.mark.parametrize("window", [{}, {"offset": 2, "limit": 1}])
def test_read_artifact_model_context_contains_each_returned_line_once(tmp_path, window):
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    identifier = store.save("UNIQUE_FIRST\nUNIQUE_SECOND\nUNIQUE_THIRD", source="fixture", conversation_id="conv_resource_owner", workspace_root=tmp_path)
    context = ToolExecutionContext(permission=PermissionContext(), conversation_id="conv_resource_owner", workspace_root=tmp_path)
    result = asyncio.run(ReadArtifactTool(store).execute({"artifact_id": identifier, **window}, context=context))
    model_result = result.to_context_string()
    assert model_result.count("UNIQUE_SECOND") == 1
    assert ("UNIQUE_FIRST" in model_result) == (not window)
    assert result.content_preview is None


def test_paged_read_artifact_does_not_resend_the_artifact_head(tmp_path) -> None:
    # Paging exists to avoid pulling in content the model did not ask for.
    # content_preview is rendered into the model-visible text by
    # ToolResult.to_context_string, so emitting a head preview alongside an
    # explicit line window shipped both the requested window and the first
    # ~1600 chars of the artifact on every paged read.
    from backend.tools.agent_artifact_tools import ReadArtifactTool
    from backend.tools.registry import ToolRegistry

    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    artifact_id = store.save(
        content="\n".join(f"LINE{i:04d}_{'head' if i < 100 else 'tail'}" for i in range(1, 601)),
        source="test",
        type="test",
    )
    tool = ReadArtifactTool(store)

    paged = asyncio.run(tool.execute({"artifact_id": artifact_id, "offset": 500, "limit": 5}))
    rendered = paged.to_context_string()
    assert "LINE0500_tail" in rendered
    assert "LINE0001_head" not in rendered
    assert paged.content_preview is None

    # Unpaged reads return the requested body once; a second head preview
    # would duplicate the same model-visible text.
    unpaged = asyncio.run(tool.execute({"artifact_id": artifact_id}))
    assert unpaged.content_preview is None
    unpaged_rendered = unpaged.to_context_string()
    assert unpaged_rendered.count("LINE0001_head") == 1
    assert unpaged_rendered.count("LINE0600_tail") == 1

    # Invalid windows are rejected at the real schema boundary instead of
    # silently expanding the request to an unpaged artifact read.
    registry = ToolRegistry()
    registry.register(tool)
    for invalid in ({"offset": 0}, {"limit": -1}, {"offset": "abc"}, {"offset": True}):
        result = asyncio.run(registry.execute(tool.name, {"artifact_id": artifact_id, **invalid}))
        assert result.error_kind == "validation_error", invalid
