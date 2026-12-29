from __future__ import annotations

import json

import pytest

from backend.config import load_config
from backend.llm.model_catalog import (
    clear_custom_model_catalog,
    custom_model_catalog_snapshot,
    responses_model_catalog_entry,
)
from backend.llm.model_runtime import ModelRuntime
from backend.services.draft_model_selection_service import draft_model_selection
from backend.services.llm_adapter_factory import build_provider_adapter


@pytest.mark.asyncio
async def test_w11rpc_11_model_catalog_json_isolated_across_workspaces_and_removal(tmp_path, monkeypatch):
    state = tmp_path / "state"
    state.mkdir()
    settings_file = state / "settings.json"
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "managed"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "requirements.toml"))
    monkeypatch.delenv("MINICODE_MAX_CONTEXT_TOKENS", raising=False)
    monkeypatch.setattr("backend.config_helpers.STATE_ROOT", state, raising=False)
    monkeypatch.setattr("backend.config_helpers.SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr("backend.config.STATE_ROOT", state, raising=False)
    monkeypatch.setattr("backend.config.SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr("backend.config_layers.STATE_ROOT", state, raising=False)
    monkeypatch.setattr("backend.config_layers.SETTINGS_FILE", settings_file, raising=False)
    clear_custom_model_catalog()

    model_slug = "gpt-6-astra"
    baseline_entry = responses_model_catalog_entry(model_slug)
    assert baseline_entry is not None
    baseline = baseline_entry.context_window
    assert baseline == 272_000

    workspaces = {name: tmp_path / name for name in ("a", "b", "c")}
    for ws in workspaces.values():
        (ws / ".minicode").mkdir(parents=True)

    settings = {
        "projects": {str(path): {"trust_level": "trusted"} for path in workspaces.values()},
        "llm": {
            "provider": "custom",
            "custom": {
                "base_url": "http://127.0.0.1:1/v1",
                "api_key": "catalog-fixture-key",
                "model": model_slug,
                "models": [model_slug],
                "wire_api": "responses",
                "proxy_mode": "direct",
            },
        },
    }
    (state / "settings.json").write_text(json.dumps(settings))

    def install(name: str, context: int) -> None:
        ws = workspaces[name]
        catalog_file = ws / "catalog.json"
        catalog_file.write_text(
            json.dumps(
                {
                    "models": [
                        {
                            "slug": model_slug,
                            "context_window": context,
                            "max_context_window": context,
                            "supported_reasoning_levels": ["low", "medium", "high", "xhigh", "max", "ultra"],
                            "default_reasoning_level": "low",
                        }
                    ]
                }
            )
        )
        (ws / ".minicode" / "config.toml").write_text(f"model_catalog_json = {json.dumps(str(catalog_file))}\n")

    async def assert_all_consumers(ws_name: str, expected_ctx: int, expected_has_catalog: bool) -> None:
        ws = workspaces[ws_name]
        cfg = load_config(cwd=ws, resolve_credentials=False)
        assert bool(cfg.custom_model_catalog) is expected_has_catalog
        runtime = ModelRuntime(
            settings_snapshot=cfg.config_layer_stack.effective_config(),
            provider_configs={},
            cwd=ws,
        )
        adapter = None
        try:
            model = runtime.get_model("custom", model_slug)
            assert model is not None
            adapter = build_provider_adapter("custom", model_slug, model_runtime=runtime)
            draft = await draft_model_selection(str(ws))
            assert cfg.llm.context_window == expected_ctx
            assert cfg.token_budget.total == expected_ctx
            assert model.context_window == expected_ctx
            assert adapter.capabilities.context_window == expected_ctx
            assert draft["context_window"] == expected_ctx
            # Global custom catalog must NEVER be polluted by workspace config loading.
            assert custom_model_catalog_snapshot() == {}
        finally:
            if adapter is not None:
                await adapter.aclose()
            runtime.retire()

    await assert_all_consumers("b", baseline, False)
    install("a", 120_000)
    await assert_all_consumers("a", 120_000, True)
    await assert_all_consumers("b", baseline, False)

    # Removing catalog config from A immediately restores baseline window.
    (workspaces["a"] / ".minicode" / "config.toml").unlink()
    await assert_all_consumers("a", baseline, False)

    # Loading workspace C must not pollute workspace B, and coexisting runtimes stay isolated.
    install("c", 240_000)
    await assert_all_consumers("c", 240_000, True)
    await assert_all_consumers("b", baseline, False)

    cfg_c = load_config(cwd=workspaces["c"], resolve_credentials=False)
    cfg_b = load_config(cwd=workspaces["b"], resolve_credentials=False)
    rt_c = ModelRuntime(settings_snapshot=cfg_c.config_layer_stack.effective_config(), provider_configs={}, cwd=workspaces["c"])
    rt_b = ModelRuntime(settings_snapshot=cfg_b.config_layer_stack.effective_config(), provider_configs={}, cwd=workspaces["b"])
    try:
        assert rt_c.get_model("custom", model_slug).context_window == 240_000
        assert rt_b.get_model("custom", model_slug).context_window == baseline
        # Refreshing rt_c without model_catalog_json immediately reverts it to baseline.
        rt_c.refresh(settings_snapshot=cfg_b.config_layer_stack.effective_config())
        assert rt_c.get_model("custom", model_slug).context_window == baseline
    finally:
        rt_c.retire()
        rt_b.retire()
