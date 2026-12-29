from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from backend.llm import model_runtime, model_runtime_definitions
from backend.services import llm_provider_service


def _anthropic_request(*, base_url: str, model: str = "claude-test") -> SimpleNamespace:
    section = SimpleNamespace(
        api_key="",
        base_url=base_url,
        model=model,
        model_metadata={},
        manual_models=[model],
    )
    return SimpleNamespace(provider="anthropic", anthropic=section)


def test_config_command_fails_closed_when_bash_is_unavailable(monkeypatch) -> None:
    """A missing Bash must not make provider config use platform shell=True."""

    monkeypatch.setattr(model_runtime_definitions.Path, "is_file", lambda _path: False)
    monkeypatch.setattr(model_runtime_definitions.shutil, "which", lambda _name: None)

    def forbidden_subprocess(*_args, **_kwargs):
        pytest.fail("config command execution must not fall back to shell=True")

    monkeypatch.setattr(model_runtime_definitions.subprocess, "run", forbidden_subprocess)

    with pytest.raises(model_runtime.ProviderRegistrationError, match="Failed to resolve"):
        model_runtime.resolve_config_value(
            "!echo should-not-run",
            description="test provider value",
        )


def test_anthropic_refresh_resolves_key_for_incoming_base_url(monkeypatch) -> None:
    current = {
        "api_key": "old-endpoint-key",
        "base_url": "https://old.example/v1",
        "model": "old-model",
        "model_metadata": {},
    }
    resolved: list[tuple[str, str]] = []
    calls: list[tuple[str, str, str]] = []
    monkeypatch.setattr(llm_provider_service, "get_anthropic_settings", lambda: current)
    monkeypatch.setattr(
        llm_provider_service,
        "resolve_provider_api_key_for_base_url",
        lambda provider, base_url: resolved.append((provider, base_url)) or "scoped-new-key",
    )

    async def fetch_models(
        base_url: str,
        api_key: str,
        *,
        proxy_mode: str = "direct",
        headers: dict[str, str] | None = None,
        auth_header: bool = True,
    ) -> list[str]:
        calls.append(("models", base_url, api_key))
        return []

    refresh = asyncio.run(
        llm_provider_service.refresh_llm_models(
            _anthropic_request(base_url="https://new.example/v1"),
            fetch_anthropic_models=fetch_models,
        )
    )
    assert refresh["source"] == "manual"
    assert resolved == [("anthropic", "https://new.example/v1")]
    assert calls[0] == ("models", "https://new.example/v1", "scoped-new-key")
