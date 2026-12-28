"""Native descriptor values survive each real provider registration entrance."""

import pytest

from backend.llm.model_runtime import ModelRuntime
from backend.llm.provider_contracts import ProviderRegistrationError


FIELDS = ("context_window", "max_context_window", "auto_compact_token_limit",
          "effective_context_window_percent")


def runtime_for(tmp_path, declaration, *, entrance):
    config = {"api": "openai-responses", "api_key": "fixture",
              "base_url": "http://127.0.0.1:65535/v1",
              "models": [{"id": "arithmetic", **declaration}]}
    if entrance == "override":
        config["models"] = [{"id": "arithmetic"}]
        config["model_overrides"] = {"arithmetic": declaration}
    runtime = ModelRuntime(settings_snapshot={}, provider_configs=(
        {} if entrance == "extension" else {"native": config}), cwd=tmp_path)
    if entrance == "extension":
        try:
            runtime.register_provider("native", config)
        except BaseException:
            runtime.retire()
            raise
    return runtime


@pytest.mark.parametrize("entrance", ["config", "override", "extension"])
@pytest.mark.parametrize("value", [0, -3, -(2**63), 9_007_199_254_740_992, 2**63-1])
def test_signed_descriptor_survives_registry_entrances(tmp_path, entrance, value):
    declaration = dict.fromkeys(FIELDS, value)
    runtime = runtime_for(tmp_path, declaration, entrance=entrance)
    try:
        model = runtime.get_model("native", "arithmetic")
        assert {key: model.extra[key] for key in FIELDS} == declaration
        assert model.context_window == value
        assert model.max_context_window == value
        assert model.max_tokens > 0
    finally:
        runtime.retire()


@pytest.mark.parametrize("entrance", ["config", "override", "extension"])
@pytest.mark.parametrize("field", FIELDS)
@pytest.mark.parametrize("value", [True, 1.5, float("inf"), 2**63, -(2**63)-1])
def test_invalid_descriptor_cannot_enter_the_registry(tmp_path, entrance, field, value):
    with pytest.raises(ProviderRegistrationError, match=field):
        runtime_for(tmp_path, {field: value}, entrance=entrance)


@pytest.mark.parametrize("entrance", ["config", "override", "extension"])
def test_optional_nulls_and_required_percent_have_native_types(tmp_path, entrance):
    declaration = dict.fromkeys(FIELDS[:-1])
    runtime = runtime_for(tmp_path, declaration, entrance=entrance)
    try:
        model = runtime.get_model("native", "arithmetic")
        assert {key: model.extra[key] for key in declaration} == declaration
    finally:
        runtime.retire()
    with pytest.raises(ProviderRegistrationError, match="effective_context_window_percent"):
        runtime_for(tmp_path, {"effective_context_window_percent": None}, entrance=entrance)


@pytest.mark.parametrize("entrance", ["config", "override", "extension"])
@pytest.mark.parametrize("value", [0, -1, 9_007_199_254_740_992])
def test_host_output_limit_keeps_its_own_positive_contract(tmp_path, entrance, value):
    with pytest.raises(ProviderRegistrationError, match="max_tokens"):
        runtime_for(tmp_path, {"context_window": 0, "max_tokens": value}, entrance=entrance)
