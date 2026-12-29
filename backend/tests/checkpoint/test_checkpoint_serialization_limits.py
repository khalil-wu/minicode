from __future__ import annotations

import json

from backend.agent.checkpoint import MAX_CHECKPOINT_BYTES, save_checkpoint
from backend.agent.context import ContextBuilder


def test_context_snapshot_bounds_work_before_checkpoint_serialization() -> None:
    context = ContextBuilder()
    for index in range(20):
        context.append_user(f"message-{index}:" + ("x" * 100))

    snapshot = context.export_snapshot(max_messages=5, max_chars=120)

    # The bound applies to the complete serialized message group, not only its
    # content string. At 120 chars even one schema-complete message cannot fit.
    assert snapshot["history"] == []
    assert all(not item["content"].startswith("message-15:") for item in snapshot["history"])


def test_checkpoint_is_compact_and_globally_bounded(tmp_path) -> None:
    huge = "x" * 100_000
    path = save_checkpoint(
        session_id="bounded",
        user_message=huge,
        iterations=1,
        reply=huge,
        messages=[{"role": "tool", "content": huge, "nested": [huge] * 400}] * 200,
        tool_calls=[],
        active_skills=[huge] * 400,
        disabled_tools={huge},
        stopped_reason="interrupted",
        last_mutation_index=0,
        base_dir=tmp_path,
    )

    raw = path.read_bytes()
    assert len(raw) <= MAX_CHECKPOINT_BYTES
    assert b"\n  " not in raw
    assert json.loads(raw)["checksum"]
