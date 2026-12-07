"""Pinned ModelInfo Option<i64> resolution and release arithmetic consumers."""
from __future__ import annotations

from copy import deepcopy
import json
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.context_window import ContextWindowConfig
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.config import AppConfig, LLMSettings
from backend.llm.base import LLMAdapter
from backend.llm.capabilities import ProviderCapabilities
from backend.llm.model_runtime import ModelRuntime
from backend.llm.provider_contracts import ModelDefinition


I64_MIN = -(1 << 63)
I64_MAX = (1 << 63) - 1


class _Model(LLMAdapter):
    capabilities = ProviderCapabilities(provider="native", model="arithmetic", context_window=100)

    async def simple_chat(self, messages, *, max_tokens=None):
        raise AssertionError("Arithmetic consumer must not contact a provider")

    async def stream_chat(self, messages, tools=None, metadata=None):
        raise AssertionError("Arithmetic consumer must not contact a provider")
        yield


def descriptor(extra, *, window=100, maximum=200):
    return ModelDefinition("native", "arithmetic", "Arithmetic", "openai-responses",
        "http://127.0.0.1:65535/v1", context_window=window,
        max_context_window=maximum, extra=extra)


@pytest.mark.parametrize("extra,override,window,limits", [
    ({}, None, 100, (90, 95)),
    ({"context_window": 0, "max_context_window": 99}, None, 0, (0, 0)),
    ({"context_window": None, "max_context_window": 99}, None, 99, (89, 94)),
    ({"context_window": None, "max_context_window": None}, None, None, (None, None)),
    ({"context_window": -3}, None, -3, (-2, -2)),
    ({"context_window": None, "max_context_window": -3}, None, -3, (-2, -2)),
    ({"context_window": 100, "max_context_window": 0}, 64, 0, (0, 0)),
    ({"context_window": 100, "max_context_window": -3}, 64, -3, (-2, -2)),
])
def test_native_presence_and_signed_maximum_precede_compatibility_limits(extra, override, window, limits):
    config = ContextWindowConfig(model_context_window=override)
    model = descriptor(extra)
    assert config.resolved_context_window(_Model(), model) == window
    assert config.limits(_Model(), model) == limits


@pytest.mark.parametrize("auto,expected", [(None, 90), (0, 0), (-3, -3), (200, 90)])
def test_native_auto_limit_retains_zero_and_negative_values(auto, expected):
    model = descriptor({"context_window": 100, "auto_compact_token_limit": auto})
    assert ContextWindowConfig().limits(_Model(), model) == (expected, 95)


@pytest.mark.parametrize("window,percent,auto,usable", [
    (100, 0, 90, 0),
    (100, -95, 90, -95),
    (100, 101, 90, 101),
    (-3, 95, -2, -2),
    (-3, -95, -2, 2),
    (I64_MAX, 95, 922_337_203_685_477_579, 92_233_720_368_547_758),
    (I64_MIN, 95, -922_337_203_685_477_580, -92_233_720_368_547_758),
    (I64_MIN, -1, -922_337_203_685_477_580, 92_233_720_368_547_758),
    (1, I64_MAX, 0, 92_233_720_368_547_758),
    (-1, I64_MAX, 0, -92_233_720_368_547_758),
])
def test_source_release_auto_wraps_while_usable_saturates_and_division_truncates(window, percent, auto, usable):
    # protocol/src/openai_models.rs:571-584 and Cargo.toml [profile.release].
    # Expected values are fixed native i64 outcomes, including overflow edges.
    model = descriptor({"context_window": window, "effective_context_window_percent": percent})
    assert ContextWindowConfig().limits(_Model(), model) == (auto, usable)


@pytest.mark.parametrize("field", ["context_window", "max_context_window",
    "auto_compact_token_limit", "effective_context_window_percent"])
@pytest.mark.parametrize("bad", [True, False, 1.5, float("inf"), float("nan"), I64_MIN - 1, I64_MAX + 1])
def test_malformed_direct_extra_is_ignored_at_the_consumer_boundary(field, bad):
    model = descriptor({field: bad})
    assert ContextWindowConfig().limits(_Model(), model) == (90, 95)


def test_compatibility_zero_remains_unknown_and_malformed_typed_fields_are_ignored():
    config = ContextWindowConfig()
    assert config.limits(_Model(), descriptor({}, window=0, maximum=0)) == (None, None)
    for value in (True, 1.5, float("inf"), I64_MAX + 1):
        direct = SimpleNamespace(context_window=value, max_context_window=0, extra={})
        assert config.limits(_Model(), direct) == (None, None)


@pytest.mark.parametrize("window,expected,known", [(0, 0, True), (-3, -2, True), (None, None, False)])
def test_registered_native_window_reaches_captured_status_and_cold_snapshot(tmp_path, window, expected, known):
    declaration = {"id": "arithmetic", "context_window": window, "max_context_window": None}
    runtime = ModelRuntime(settings_snapshot={}, provider_configs={"native": {
        "api": "openai-responses", "base_url": "http://127.0.0.1:65535/v1",
        "api_key": "fixture", "models": [declaration]}}, cwd=tmp_path)
    try:
        model = runtime.get_model("native", "arithmetic")
        assert model.extra["context_window"] == window
        captured = ModelExecutionSnapshot(AppConfig(llm=LLMSettings(api_key="")),
            _Model(), "native", "arithmetic", model_info=model)
        builder = ContextBuilder(llm=captured.llm, workspace_root=tmp_path, conversation_id="arithmetic")
        builder.bind_context_window_model(captured, startup=True)
        builder.append_assistant("original body")
        before = builder.context_window_status(snapshot={"used": 5})
        assert before["full_context_window_limit"] == expected
        assert before["token_limit_reached"] is known
        assert before["tokens_left"] == (0 if known else None)

        saved = json.loads(json.dumps(builder.export_snapshot()))
        original = deepcopy(saved["history"])
        resumed = ContextBuilder(llm=captured.llm, workspace_root=tmp_path, conversation_id="arithmetic")
        resumed.load_snapshot(saved)
        resumed.bind_context_window_model(captured, startup=True)
        assert resumed.context_window_status(snapshot={"used": 5}) == before
        assert resumed.export_snapshot()["history"] == original
    finally:
        runtime.retire()
