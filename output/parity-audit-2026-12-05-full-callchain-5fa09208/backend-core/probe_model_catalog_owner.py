"""Real config files -> draft/runtime/factory consumers of catalog ownership.

No production function is patched. Catalog fixtures copy complete reference
ModelInfo records and only alter their context limits. No provider request,
browser, AppServer RPC, or full agent turn is run.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
MODEL = "gpt-6-astra"


async def run(task_root: Path) -> None:
    from backend.config import load_config
    from backend.llm.model_runtime import ModelRuntime
    from backend.services.draft_model_selection_service import draft_model_selection
    from backend.services.llm_adapter_factory import build_provider_adapter

    state = task_root / "state"
    state.mkdir()
    workspaces = {name: task_root / name for name in ("a", "b", "c")}
    for workspace in workspaces.values():
        (workspace / ".minicode").mkdir(parents=True)
    settings = {
        "projects": {str(path): {"trust_level": "trusted"} for path in workspaces.values()},
        "llm": {"provider": "custom", "custom": {
            "base_url": "http://127.0.0.1:1/v1", "api_key": "catalog-fixture-key",
            "model": MODEL, "models": [MODEL], "wire_api": "responses", "proxy_mode": "direct",
        }},
    }
    (state / "settings.json").write_text(json.dumps(settings))
    source = json.loads((ROOT / ".tmp/codex-src/codex-rs/models-manager/models.json").read_text())
    original = next(model for model in source["models"] if model["slug"] == MODEL)
    baseline = original["context_window"]
    assert baseline == 272_000

    def install(name: str, context: int) -> None:
        workspace = workspaces[name]
        entry = deepcopy(original)
        entry.update(context_window=context, max_context_window=context)
        catalog_file = workspace / "catalog.json"
        catalog_file.write_text(json.dumps({"models": [entry]}))
        (workspace / ".minicode/config.toml").write_text(
            "model_catalog_json = " + json.dumps(str(catalog_file)) + "\n"
        )

    rows = []

    async def observe(name: str, workspace_name: str, expected: int, actual: int, configured: bool) -> None:
        workspace = workspaces[workspace_name]
        config = load_config(cwd=workspace, resolve_credentials=False)
        assert bool(config.custom_model_catalog) == configured
        runtime = ModelRuntime(settings_snapshot=config.config_layer_stack.effective_config(),
                               provider_configs={}, cwd=workspace)
        adapter = None
        try:
            model = runtime.get_model("custom", MODEL)
            adapter = build_provider_adapter("custom", MODEL, model_runtime=runtime)
            draft = draft_model_selection(str(workspace))
            values = {
                "config_llm_context": config.llm.context_window,
                "config_token_budget_total": config.token_budget.total,
                "runtime_model_context": model.context_window,
                "adapter_context": adapter.capabilities.context_window,
                "draft_context": draft["context_window"],
            }
            assert all(value == actual for value in values.values()), values
            rows.append({"case": name, "workspace": workspace_name,
                         "own_config_has_catalog": configured, "expected_context": expected,
                         "actual_consumers": values, "matches_reference_owner": actual == expected})
        finally:
            if adapter is not None:
                await adapter.aclose()
            runtime.retire()

    await observe("cold_no_catalog_control", "b", baseline, baseline, False)
    install("a", 120_000)
    await observe("explicit_catalog_a_control", "a", 120_000, 120_000, True)
    await observe("unrelated_workspace_after_a", "b", baseline, 120_000, False)
    (workspaces["a"] / ".minicode/config.toml").unlink()
    await observe("catalog_removed_same_workspace", "a", baseline, 120_000, False)
    install("c", 240_000)
    await observe("explicit_catalog_c_control", "c", 240_000, 240_000, True)
    await observe("unrelated_workspace_after_c", "b", baseline, 240_000, False)
    assert [row["matches_reference_owner"] for row in rows] == [True, True, False, False, True, False]
    result = {
        "cases": rows,
        "scope": "Production project trust/config loading, AppConfig budget, ModelRuntime, adapter factory and draft_model_selection. Complete reference model records with synthetic context limits. No mocks, provider HTTP, AppServer RPC, browser or full agent turn. Temporary state and workspace files are removed.",
        "sha256": {path: hashlib.sha256((ROOT / path).read_bytes()).hexdigest() for path in [
            "backend/config.py", "backend/config_helpers.py", "backend/llm/model_catalog.py",
            "backend/llm/model_runtime.py", "backend/llm/model_runtime_definitions.py",
            "backend/services/draft_model_selection_service.py", "backend/services/llm_adapter_factory.py",
            ".tmp/codex-src/codex-rs/core/src/thread_manager/model_catalog.rs",
            ".tmp/codex-src/codex-rs/model-provider/src/provider.rs",
        ]},
    }
    Path(__file__).with_suffix(".json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="catalog-owner-", dir=Path(__file__).parent) as temporary:
        task_root = Path(temporary)
        os.environ["MINICODE_STATE_ROOT"] = str(task_root / "state")
        os.environ["MINICODE_MANAGED_SETTINGS_DIR"] = str(task_root / "managed")
        os.environ["MINICODE_REQUIREMENTS_FILE"] = str(task_root / "requirements.toml")
        os.environ.pop("MINICODE_MAX_CONTEXT_TOKENS", None)
        asyncio.run(run(task_root))
