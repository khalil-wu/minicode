from __future__ import annotations

from types import SimpleNamespace

from backend.services.health_service import build_health_payload


def test_health_reports_starting_until_bootstrap_is_ready() -> None:
    starting = build_health_payload(bootstrap=None, active_sessions=0)
    assert starting["status"] == "starting"
    assert starting["ready"] is False

    bootstrap = SimpleNamespace(
        config=object(),
        file_memory=object(),
        skill_manager=SimpleNamespace(list_all=lambda: []),
        mcp_manager=None,
    )
    ready = build_health_payload(bootstrap=bootstrap, active_sessions=1)
    assert ready["ready"] is True
    assert ready["status"] in {"ok", "degraded"}
