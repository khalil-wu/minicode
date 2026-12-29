from __future__ import annotations

import json
import os
import sys
from unittest.mock import patch

import pytest

from backend.config import load_llm_settings
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.gcp import gcp_command_config, setup_gcp_provider
from backend.llm.model_runtime import ModelRuntime
from backend.services.llm_adapter_factory import build_provider_adapter
from backend.tests.providers.test_bedrock_provider_chain import endpoint


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "explicit_file,ambient_file,expected_token,expected_basename",
    [
        (False, True, "ambient-file-token", "ambient.json"),
        (True, True, "selected-file-token", "selected.json"),
        (True, False, "selected-file-token", "selected.json"),
    ],
)
async def test_w8rs1_03_gcp_credential_file_reaches_auth_subprocess_and_http(
    tmp_path, explicit_file, ambient_file, expected_token, expected_basename
):
    selected = tmp_path / "selected.json"
    ambient = tmp_path / "ambient.json"
    selected.write_text(json.dumps({"type": "service_account", "fixture_token": "selected-file-token"}))
    ambient.write_text(json.dumps({"type": "service_account", "fixture_token": "ambient-file-token"}))

    script = tmp_path / "fixture_auth.py"
    script.write_text(
        "import json, os, pathlib\n"
        'val = os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", "")\n'
        'pathlib.Path("observed.json").write_text(json.dumps({"basename": pathlib.Path(val).name if val else None}))\n'
        'print(json.loads(pathlib.Path(val).read_text())["fixture_token"] if val else "default-adc-token")\n',
        encoding="utf-8",
    )

    env = {
        k: v
        for k, v in os.environ.items()
        if k not in {"GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"}
    }
    if ambient_file:
        env["GOOGLE_APPLICATION_CREDENTIALS"] = str(ambient)

    with patch.dict(os.environ, env, clear=True):
        with endpoint() as (url, requests):
            config: dict = {
                "base_url": url,
                "auth": {"command": sys.executable, "args": [str(script)], "cwd": str(tmp_path)},
                "proxy_mode": "direct",
            }
            if explicit_file:
                config["credential_file"] = str(selected)
            settings = {"llm": {"provider": "gcp", "gcp": {"model": "gpt-6-astra"}}, "model_providers": {"gcp": config}}
            parsed = load_llm_settings(settings, cwd=tmp_path)
            assert parsed.provider == "gcp" and parsed.command_auth is not None
            if explicit_file:
                assert parsed.command_auth["env"]["GOOGLE_APPLICATION_CREDENTIALS"] == str(selected)
            else:
                assert "GOOGLE_APPLICATION_CREDENTIALS" not in parsed.command_auth.get("env", {})

            runtime = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=tmp_path)
            adapter = None
            try:
                await runtime.refresh_provider_auth("gcp")
                owner = runtime._gcp_auth()
                if explicit_file:
                    assert owner.request_auth.config["env"]["GOOGLE_APPLICATION_CREDENTIALS"] == str(selected)
                adapter = build_provider_adapter("gcp", "gpt-6-astra", model_runtime=runtime)
                assert await adapter.simple_chat([LLMMessage(role="user", content="side")]) == "AWS_RESULT"
                events = [ev async for ev in adapter.stream_chat([LLMMessage(role="user", content="main")])]
                assert any(ev.type == StreamEventType.TEXT_CHUNK and ev.content == "AWS_RESULT" for ev in events)
                assert len(requests) == 2
                auth_headers = [{k.lower(): v for k, v in hdrs.items()}["authorization"] for _, hdrs, _, _ in requests]
                assert auth_headers == [f"Bearer {expected_token}"] * 2
                observed = json.loads((tmp_path / "observed.json").read_text())
                assert observed["basename"] == expected_basename
            finally:
                if adapter is not None:
                    await adapter.aclose()
                runtime.retire()


def test_w8rs1_03_gcp_command_config_rejects_relative_credential_file(tmp_path):
    with pytest.raises(ValueError, match="absolute path"):
        gcp_command_config({"credential_file": "relative/sa.json"}, cwd=tmp_path)


@pytest.mark.asyncio
async def test_w8rs1_03_setup_gcp_provider_and_handler_refresh_runtime(tmp_path, monkeypatch):
    from backend.app_server.extended_handlers import AppServerExtendedHandlersMixin
    from backend.llm.gcp import GcpSetupError

    state = tmp_path / "state"
    state.mkdir()
    settings_file = state / "settings.json"
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "managed"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "requirements.toml"))
    monkeypatch.setattr("backend.config_helpers.STATE_ROOT", state, raising=False)
    monkeypatch.setattr("backend.config_helpers.SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr("backend.config.STATE_ROOT", state, raising=False)
    monkeypatch.setattr("backend.config.SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr("backend.config_layers.STATE_ROOT", state, raising=False)
    monkeypatch.setattr("backend.config_layers.SETTINGS_FILE", settings_file, raising=False)

    selected = tmp_path / "sa-setup.json"
    selected.write_text(json.dumps({"type": "service_account", "fixture_token": "setup-selected-token"}))
    auth_script = tmp_path / "setup_auth.py"
    auth_script.write_text(
        "import json, os, pathlib\n"
        'p = os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", "")\n'
        'assert p, "missing GOOGLE_APPLICATION_CREDENTIALS"\n'
        'print(json.loads(pathlib.Path(p).read_text())["fixture_token"])\n',
        encoding="utf-8",
    )
    settings_file.write_text(
        json.dumps(
            {
                "llm": {"provider": "gcp", "gcp": {"model": "gpt-6-astra"}},
                "model_providers": {
                    "gcp": {
                        "auth": {"command": sys.executable, "args": [str(auth_script)], "cwd": str(tmp_path)},
                    }
                },
            }
        )
    )

    # Empty string must be rejected rather than silently clearing.
    with pytest.raises(GcpSetupError) as exc_info:
        await setup_gcp_provider(project_id="demo-proj", location="us-central1", credential_file="", cwd=tmp_path)
    assert exc_info.value.reason == "credentialFileInvalid"

    # AppServer handler persists credentialFile, verifies auth command using it, and refreshes model_runtime.
    from backend.config import load_config_layer_stack

    runtime = ModelRuntime(
        settings_snapshot=load_config_layer_stack(cwd=tmp_path).effective_config(),
        provider_configs={},
        cwd=tmp_path,
    )
    try:
        assert "GOOGLE_APPLICATION_CREDENTIALS" not in runtime._gcp_auth().request_auth.config.get("env", {})

        class _Harness(AppServerExtendedHandlersMixin):
            def __init__(self, rt, ws):
                self.model_runtime = rt
                self.default_workspace = ws

        harness = _Harness(runtime, tmp_path)
        resp = await harness.handle_account_gcp_setup(
            {
                "projectId": "demo-proj",
                "location": "us-central1",
                "credentialFile": str(selected),
                "verifyAuthCommand": True,
            },
            None,  # type: ignore[arg-type]
        )
        assert resp == {}
        owner = runtime._gcp_auth()
        assert owner.request_auth.config["env"]["GOOGLE_APPLICATION_CREDENTIALS"] == str(selected.resolve())
        assert await owner.request_auth.token(force=True) == "setup-selected-token"

        # Clearing credential_file=None removes it cleanly from persisted settings and refreshed runtime.
        await harness.handle_account_gcp_setup(
            {
                "projectId": "demo-proj",
                "location": "us-central1",
                "credentialFile": None,
                "verifyAuthCommand": False,
            },
            None,  # type: ignore[arg-type]
        )
        assert "GOOGLE_APPLICATION_CREDENTIALS" not in runtime._gcp_auth().request_auth.config.get("env", {})
    finally:
        runtime.retire()
