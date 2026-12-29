from __future__ import annotations

from datetime import datetime

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState


def test_long_lived_context_date_advances_across_midnight(monkeypatch):
    from backend.agent import context as context_module

    builder = ContextBuilder()
    current = datetime(2026, 10, 2, 12).astimezone()

    class Clock:
        @staticmethod
        def now():
            return current

    monkeypatch.setattr(context_module, "datetime", Clock)
    state = AgentState("audit")
    assert "<current_date>2026-10-02</current_date>" in builder._build_environment_context_xml(state)
    current = datetime(2026, 10, 3, 12).astimezone()
    assert "<current_date>2026-10-03</current_date>" in builder._build_environment_context_xml(state)
