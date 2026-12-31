"""Desktop 49173 PersistentTurnBudget in bundled and provider-owned model messages."""
import json
from pathlib import Path

import pytest

from backend.llm.model_runtime_definitions import _native_bundled_model_catalog
from backend.services.llm_provider_helpers import parse_native_model_catalog


def test_native_catalog_preserves_the_desktop_budget_only_for_models_that_supply_it():
    source = Path(__file__).parents[2] / "llm" / "source_models_catalog.json"
    raw = json.loads(source.read_text(encoding="utf-8"))["models"]
    models = {model["slug"]: model["model_messages"] for model in _native_bundled_model_catalog()}
    for record in raw:
        original = record["model_messages"]
        decoded = models[record["slug"]]
        assert decoded.get("persistent_turn_budget") == original.get("persistent_turn_budget")
    budget = models["gpt-6.3-astra"]["persistent_turn_budget"]
    assert budget["budget_seconds"] == 86400
    assert budget["refresh_interval_seconds"] == 43200
    assert budget["deadline_template"] == "The task deadline is {{ deadline }}."


def _decode(budget):
    model = {
        "slug": "custom", "display_name": "Custom", "supported_reasoning_levels": [],
        "shell_type": "unified_exec", "visibility": "list", "supported_in_api": True,
        "priority": 1, "support_verbosity": False, "truncation_policy": {"mode": "bytes", "limit": 10000},
        "experimental_supported_tools": [],
        "model_messages": {"instructions_template": "Test", "persistent_turn_budget": budget},
    }
    decoded, = parse_native_model_catalog({"models": [model]}, explicit=True)
    return decoded["model_messages"]["persistent_turn_budget"]


@pytest.mark.parametrize("interval", [{}, {"refresh_interval_seconds": None}, {"refresh_interval_seconds": 2**32 - 1}])
def test_budget_preserves_provider_text_and_optional_interval(interval):
    assert _decode(None) is None
    budget = {"instructions": "  保持原文\n", "deadline_template": "{{ deadline }}", "budget_seconds": 0, **interval}
    assert _decode({**budget, "unknown": 1}) == budget


@pytest.mark.parametrize("key", ["instructions", "deadline_template", "budget_seconds"])
def test_budget_requires_non_null_instructions_deadline_and_duration(key):
    budget = {"instructions": "Run", "deadline_template": "Until {{ deadline }}", "budget_seconds": 1}
    del budget[key]
    for value in (budget, {**budget, key: None}, {**budget, key: []}):
        with pytest.raises(ValueError, match="failed to decode models response"):
            _decode(value)


@pytest.mark.parametrize("key", ["budget_seconds", "refresh_interval_seconds"])
@pytest.mark.parametrize("bad", [False, -1, 2**32, 1.25, "120"])
def test_budget_rejects_non_u32_durations(key, bad):
    with pytest.raises(ValueError, match="failed to decode models response"):
        _decode({"instructions": "", "deadline_template": "", "budget_seconds": 1, key: bad})
