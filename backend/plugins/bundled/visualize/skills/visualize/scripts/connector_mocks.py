"""Deterministic offline mock datasets for dashboard preview & validation."""
from __future__ import annotations

from typing import Any


def sample_metrics_series() -> dict[str, Any]:
    return {
        "id": "mock-monthly-metrics",
        "title": "Monthly active workspaces",
        "columns": ["month", "active", "retained"],
        "rows": [
            ["Jan", 120, 96],
            ["Feb", 148, 121],
            ["Mar", 184, 154],
            ["Apr", 215, 182],
        ],
        "spec": {"type": "line", "x": "month", "y": ["active", "retained"], "yLabel": "Workspaces"},
    }


def sample_sources() -> list[dict[str, str]]:
    return [
        {"id": "src-local", "label": "Local workspace snapshot", "kind": "local"},
    ]
