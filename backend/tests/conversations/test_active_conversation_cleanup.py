from __future__ import annotations

from types import SimpleNamespace

import pytest

from backend.ws.handlers.conversation import _clear_active_conversation_runtime


def test_active_conversation_cleanup_reports_context_clear_failure() -> None:
    workspace_clear_calls: list[str] = []

    def broken_clear() -> None:
        raise RuntimeError("context clear failed")

    session = SimpleNamespace(
        active_conversation_id="conversation-1",
        context_builder=SimpleNamespace(clear=broken_clear),
        session_lifecycle=SimpleNamespace(
            clear_workspace_runtime=lambda: workspace_clear_calls.append("cleared")
        ),
    )

    with pytest.raises(RuntimeError, match="Failed to clear session context"):
        _clear_active_conversation_runtime(session)

    # Keep the active id until every part of the transition can be cleared;
    # the caller can surface the failure and retry instead of using stale
    # context under a blank conversation.
    assert session.active_conversation_id == "conversation-1"
    assert workspace_clear_calls == []


def test_active_conversation_cleanup_clears_context_before_workspace_runtime() -> None:
    calls: list[str] = []

    session = SimpleNamespace(
        active_conversation_id="conversation-1",
        ws_manager=None,
        context_builder=SimpleNamespace(clear=lambda: calls.append("context")),
        session_lifecycle=SimpleNamespace(
            clear_workspace_runtime=lambda: calls.append("workspace")
        ),
    )

    _clear_active_conversation_runtime(session)

    assert calls == ["context", "workspace"]
    assert session.active_conversation_id is None
