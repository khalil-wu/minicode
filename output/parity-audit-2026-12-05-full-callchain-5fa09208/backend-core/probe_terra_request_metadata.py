"""Configured verbosity/tier -> session adapter -> actual Responses requests.

The server and model completion are fixtures. Config loading, model runtime,
session factory, option policy, HTTP serialization and SSE parsing are real.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))


async def run(task_root: Path) -> None:
    from backend.config import load_config
    from backend.llm.base import LLMMessage, StreamEventType
    from backend.llm.model_runtime import ModelRuntime
    from backend.services.llm_adapter_factory import create_session_llm
    from backend.tests.test_bedrock_provider_chain import endpoint

    catalog = json.loads((ROOT / ".tmp/codex-src/codex-rs/models-manager/models.json").read_text())
    reference = {model["slug"]: model for model in catalog["models"]}
    rows = []
    with endpoint() as (url, requests):
        for model in ("gpt-6.1-sol", "gpt-6.1-terra", "unknown-fixture-model"):
            settings = {
                "model_verbosity": "high", "service_tier": "priority",
                "llm": {"provider": "custom", "custom": {
                    "base_url": url, "api_key": "metadata-fixture-key",
                    "model": model, "models": [model], "wire_api": "responses", "proxy_mode": "direct",
                }},
            }
            (task_root / "settings.json").write_text(json.dumps(settings))
            config = load_config(cwd=None, resolve_credentials=False)
            runtime = ModelRuntime(settings_snapshot=config.config_layer_stack.effective_config(),
                                   provider_configs={}, cwd=task_root)
            adapter = create_session_llm(config, model_override=model, model_runtime=runtime)
            before = len(requests)
            try:
                assert await adapter.simple_chat([LLMMessage(role="user", content="side request")]) == "AWS_RESULT"
                events = [event async for event in adapter.stream_chat([LLMMessage(role="user", content="main request")])]
                assert any(event.type is StreamEventType.DONE for event in events)
                observed = requests[before:]
                assert len(observed) == 2
                expected = {
                    "verbosity": "high" if reference.get(model, {}).get("support_verbosity", False) else None,
                    "service_tier": "priority" if any(tier["id"] == "priority" for tier in reference.get(model, {}).get("service_tiers", [])) else None,
                }
                actual = [{"verbosity": body.get("text", {}).get("verbosity"),
                           "service_tier": body.get("service_tier")}
                          for _, _, _, body in observed]
                assert all(body["model"] == model for _, _, _, body in observed)
                assert actual == ([{"verbosity": "high", "service_tier": "priority"}] * 2
                                  if model == "gpt-6.1-sol" else [{"verbosity": None, "service_tier": None}] * 2)
                info = runtime.get_model("custom", model)
                if model == "gpt-6.1-terra":
                    assert info.context_window == 500_000 and info.max_context_window == 872_000
                rows.append({"model": model, "configured_verbosity": "high", "configured_service_tier": "priority",
                             "runtime_context_window": info.context_window,
                             "expected_request_options": expected,
                             "actual_side_and_main_options": actual,
                             "matches_reference": all(options == expected for options in actual)})
            finally:
                await adapter.aclose()
                runtime.retire()
    assert [row["matches_reference"] for row in rows] == [True, False, True]
    result = {
        "cases": rows,
        "scope": "Real settings file/config loader, ModelRuntime, create_session_llm, request policy, OpenAIAdapter simple_chat and stream_chat, actual loopback TCP with synthetic Responses completion. No mocked production function, external provider, full agent turn, browser, cloud model discovery or NodeREPL approval consumer.",
        "sha256": {path: hashlib.sha256((ROOT / path).read_bytes()).hexdigest() for path in [
            "backend/llm/model_catalog.py", "backend/llm/source-model-request-capabilities.json",
            "backend/llm/model_request_policy.py", "backend/services/llm_adapter_factory.py",
            "backend/llm/openai_adapter.py", ".tmp/codex-src/codex-rs/models-manager/models.json",
            ".tmp/codex-src/codex-rs/core/src/client.rs",
        ]},
    }
    Path(__file__).with_suffix(".json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="terra-metadata-", dir=Path(__file__).parent) as temporary:
        task_root = Path(temporary)
        os.environ["MINICODE_STATE_ROOT"] = str(task_root)
        os.environ["MINICODE_MANAGED_SETTINGS_DIR"] = str(task_root / "managed")
        os.environ["MINICODE_REQUIREMENTS_FILE"] = str(task_root / "requirements.toml")
        os.environ.pop("MINICODE_MAX_CONTEXT_TOKENS", None)
        asyncio.run(run(task_root))
