"""Configured GCP credential_file -> runtime owner -> command -> HTTP auth.

Production settings parser, ModelRuntime, factory, auth command runner and
OpenAIAdapter all participate. The command and local Responses endpoint are
controlled fixtures; no Google SDK/provider, real credentials or UI is used.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))


async def run_case(case_root, name, *, explicit_file, ambient_file):
    from backend.config import load_llm_settings
    from backend.llm.base import LLMMessage, StreamEventType
    from backend.llm.model_runtime import ModelRuntime
    from backend.services.llm_adapter_factory import build_provider_adapter
    from backend.tests.test_bedrock_provider_chain import endpoint

    case_root.mkdir()
    selected = case_root / "selected.json"
    ambient = case_root / "ambient.json"
    selected.write_text(json.dumps({"type": "service_account", "fixture_token": "selected-file-token"}))
    ambient.write_text(json.dumps({"type": "service_account", "fixture_token": "ambient-file-token"}))
    script = case_root / "fixture_auth.py"
    script.write_text('import json,os,pathlib\n'
        'value=os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", "")\n'
        'pathlib.Path("command-observed.json").write_text(json.dumps({"selected_file": pathlib.Path(value).name if value else None}))\n'
        'print(json.loads(pathlib.Path(value).read_text())["fixture_token"] if value else "default-adc-fixture-token")\n')
    env = {key: value for key, value in os.environ.items() if key not in {
        "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"}}
    if ambient_file:
        env["GOOGLE_APPLICATION_CREDENTIALS"] = str(ambient)
    with patch.dict(os.environ, env, clear=True):
        with endpoint() as (url, requests):
            config = {"base_url": url, "auth": {"command": sys.executable, "args": [str(script)], "cwd": str(case_root)},
                "proxy_mode": "direct"}
            if explicit_file:
                config["credential_file"] = str(selected)
            settings = {"llm": {"provider": "gcp", "gcp": {"model": "gpt-6-astra"}}, "model_providers": {"gcp": config}}
            parsed = load_llm_settings(settings, cwd=case_root)
            assert parsed.provider == "gcp" and parsed.command_auth is not None
            runtime = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=case_root)
            adapter = None
            try:
                await runtime.refresh_provider_auth("gcp")
                owner = runtime._gcp_auth()
                assert owner.config.get("credential_file") == (str(selected) if explicit_file else None)
                adapter = build_provider_adapter("gcp", "gpt-6-astra", model_runtime=runtime)
                assert await adapter.simple_chat([LLMMessage(role="user", content="side request")]) == "AWS_RESULT"
                events = [event async for event in adapter.stream_chat([LLMMessage(role="user", content="main request")])]
                assert any(event.type == StreamEventType.TEXT_CHUNK and event.content == "AWS_RESULT" for event in events)
                assert len(requests) == 2
                authorizations = [{k.lower(): v for k, v in headers.items()}["authorization"] for _, headers, _, _ in requests]
                observed = json.loads((case_root / "command-observed.json").read_text())
                actual_token = "ambient-file-token" if ambient_file else "default-adc-fixture-token"
                expected_token = "selected-file-token" if explicit_file else actual_token
                assert authorizations == ["Bearer " + actual_token] * 2
                return {"case": name, "explicit_credential_file_captured_by_runtime": explicit_file,
                    "auth_command_env_contains_selected_file": owner.request_auth.config.get("env", {}).get("GOOGLE_APPLICATION_CREDENTIALS") == str(selected),
                    "child_observed_file_basename": observed["selected_file"],
                    "expected_fixture_authorization": "Bearer " + expected_token,
                    "actual_main_and_side_authorization": authorizations,
                    "matches_reference_selection": actual_token == expected_token}
            finally:
                if adapter is not None:
                    await adapter.aclose()
                runtime.retire()


async def run(tmp_root):
    rows = []
    for index, (name, explicit, ambient) in enumerate([
        ("ambient_only_control", False, True),
        ("explicit_over_ambient", True, True),
        ("explicit_without_ambient", True, False),
    ]):
        rows.append(await run_case(tmp_root / str(index), name, explicit_file=explicit, ambient_file=ambient))
    assert [row["matches_reference_selection"] for row in rows] == [True, False, False]
    output = {"cases": rows,
        "scope": "Production load_llm_settings, ModelRuntime auth owner, factory, actual auth-command subprocess, OpenAIAdapter main+side Requests and real loopback TCP. Synthetic credential files/command/Responses server; no setup RPC, Google SDK/provider, genuine credentials or UI.",
        "sha256": {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in [
            "backend/llm/gcp.py", "backend/llm/command_auth.py", "backend/llm/model_runtime.py",
            "backend/services/llm_adapter_factory.py", "backend/llm/openai_adapter.py",
            ".tmp/codex-src/codex-rs/model-provider/src/auth.rs"]}}
    Path(__file__).with_suffix(".json").write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(output, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="gcp-credential-file-", dir=Path(__file__).parent) as temporary:
        task_root = Path(temporary)
        os.environ["MINICODE_STATE_ROOT"] = str(task_root / "state")
        asyncio.run(run(task_root))
