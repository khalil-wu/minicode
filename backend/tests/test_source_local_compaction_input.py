"""Source compact.rs records history and then its synthesized user input."""
from __future__ import annotations

import asyncio
from copy import deepcopy
import dataclasses
import hashlib
from pathlib import Path

import pytest

from backend.agent.codex_prompts import CODEX_SUMMARIZATION_PROMPT, CODEX_SUMMARY_PREFIX
from backend.agent.context import COMPACTION_SUMMARY_PREFIX, ContextBuilder, _extract_compaction_summary
from backend.llm.base import LLMMessage, ToolCallEvent


def test_local_compact_resources_preserve_the_pinned_source_bytes():
    resources = Path(__file__).parents[1] / "agent" / "codex_prompt_resources"
    expected = {
        "compact-prompt.md": "bcdd8c0240c38c88a1beb53b0736a606bed60b278e0170912d4ebbc7d3b419eb",
        "compact-summary-prefix.md": "e9b088e794a6bb9082ac053fcc760bd818d7e720ee4bcdc72c6e480de7b7cb0e",
    }
    for name, digest in expected.items():
        assert hashlib.sha256((resources / name).read_bytes()).hexdigest() == digest
    assert CODEX_SUMMARY_PREFIX + "\n" == COMPACTION_SUMMARY_PREFIX


@pytest.mark.parametrize("custom,focus,expected", [
    (None, "", CODEX_SUMMARIZATION_PROMPT),
    ("Configured compact input", "", "Configured compact input"),
    ("Configured compact input", "Manual compact input", "Manual compact input"),
])
def test_actual_typed_history_and_previous_summary_reach_the_summary_model(custom, focus, expected):
    class Model:
        received = None

        async def simple_chat(self, messages, *, max_tokens=None):
            self.received = deepcopy(messages)
            # Providers receive owned copies; their normalization cannot alter
            # the canonical conversation or its tool/media evidence.
            messages[1].content = "provider mutation"
            messages[3].tool_calls[0].arguments.clear()
            return "Preserved the task."

    previous = LLMMessage(role="user", content=COMPACTION_SUMMARY_PREFIX + "Prior work")
    user = LLMMessage(role="user", content="Keep original evidence", is_user_input=True,
        images=[{"media_type": "image/png", "data": "iVBORw0KGgo="}],
        attachment_refs=[{"artifact_id": "owned-image", "file_name": "evidence.png"}])
    call = LLMMessage(role="assistant", content="", tool_calls=[
        ToolCallEvent(id="source-call", name="exec_command", arguments={"cmd": "cat evidence.txt"})])
    result = LLMMessage(role="tool", content="Actual command output", tool_call_id="source-call", name="exec_command")
    history = [previous, user, call, result]
    before = [dataclasses.asdict(message) for message in history]
    model = Model()
    builder = ContextBuilder(llm=model, base_instructions="Original base", compact_prompt=custom)
    assert asyncio.run(builder._summarize_early(history, focus=focus)) == "Preserved the task."
    assert model.received[0].role == "system" and model.received[0].content == "Original base"
    assert [dataclasses.asdict(message) for message in model.received[1:-1]] == before
    assert model.received[-1].role == "user" and model.received[-1].content == expected
    assert [dataclasses.asdict(message) for message in history] == before


def test_old_snapshots_remain_readable_without_generating_retired_wrappers():
    old = "The conversation history before this point was compacted into the following summary:\n\n<summary>\nPrior work\n</summary>"
    assert _extract_compaction_summary(old) == "Prior work"
    assert _extract_compaction_summary(COMPACTION_SUMMARY_PREFIX + "Prior work") == "Prior work"
