from __future__ import annotations

from types import SimpleNamespace

import pytest

from backend.hooks.discovery import discover_hook_snapshot
from backend.hooks.http_executor import _proxy_for_url


@pytest.mark.parametrize("url,bypass", [("http://[::1]/", "::1"), ("http://[::1]/", "[::1]"), ("https://example.test/", "example.test:443"), ("https://[::1]/", "[::1]:443")])
def test_http_hook_bypasses_explicit_origin_in_no_proxy(monkeypatch, url, bypass):
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
            "http_proxy", "https_proxy", "all_proxy", "no_proxy"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HTTP_PROXY", "http://proxy.test:3128")
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.test:3128")
    monkeypatch.setenv("NO_PROXY", bypass)
    assert _proxy_for_url(url) is None
    assert _proxy_for_url("https://unmatched.test/") == "http://proxy.test:3128"


def test_optional_hook_utf16_returns_warning_snapshot_and_preserves_file(tmp_path):
    folder = tmp_path / ".minicode"
    folder.mkdir()
    path = folder / "hooks.json"
    raw = '{"hooks":{}}'.encode("utf-16")
    path.write_bytes(raw)
    requirements = SimpleNamespace(disable_all_hooks=None, allow_managed_hooks_only=None, allowed_http_hook_urls=None,
        http_hook_allowed_env_vars=None, restricts_customization_to_plugins=lambda _: False, value_for=lambda _: None, source_for=lambda _: None)
    layer = SimpleNamespace(config={}, source=SimpleNamespace(kind="user", file=str(folder / "config.toml"), project_config_folder="", source_id="audit"))
    stack = SimpleNamespace(startup_warnings=(), requirements=requirements, effective_config=lambda: {}, get_layers=lambda: [layer], fingerprint="audit")
    result = discover_hook_snapshot(config_stack=stack, workspace_root=tmp_path, workspace_trusted=True, plugin_sources=[])
    assert any("Failed to read hook settings" in warning and "hooks.json" in warning for warning in result.warnings)
    assert path.read_bytes() == raw
    path.write_text('{"hooks":{}}', encoding="utf-8")
    control = discover_hook_snapshot(config_stack=stack, workspace_root=tmp_path, workspace_trusted=True, plugin_sources=[])
    assert not control.warnings
