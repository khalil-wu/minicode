from __future__ import annotations

from unittest.mock import Mock

import pytest


@pytest.mark.parametrize("body", ["", " \n", "{truncated"])
def test_empty_or_corrupt_managed_json_cannot_fall_back_to_weaker_source(tmp_path, monkeypatch, body):
    from backend import managed_settings
    from backend.config_layers import ConfigLayerStack
    from backend.config_requirements import ConfigRequirementsError
    path = tmp_path / "managed-settings.json"
    path.write_text(body, encoding="utf-8")
    monkeypatch.setattr(managed_settings, "_load_admin_platform_settings", lambda: managed_settings.ManagedSettingsResult({}))
    fallback = Mock(side_effect=AssertionError("must not select weaker policy"))
    monkeypatch.setattr(managed_settings, "_load_windows_registry_settings", fallback)
    loaded = managed_settings.load_minicode_managed_settings(tmp_path)
    assert loaded.present and loaded.invalid and loaded.source_kind == "managed_files"
    fallback.assert_not_called()
    with pytest.raises(ConfigRequirementsError): ConfigLayerStack((), managed_policy_errors=loaded.validation_errors)
    assert path.read_text(encoding="utf-8") == body


def test_valid_empty_managed_json_remains_present_and_preserves_source_precedence(tmp_path, monkeypatch):
    from backend import managed_settings
    (tmp_path / "managed-settings.json").write_text("{}", encoding="utf-8")
    monkeypatch.setattr(managed_settings, "_load_admin_platform_settings", lambda: managed_settings.ManagedSettingsResult({}))
    fallback = Mock(side_effect=AssertionError("must not select weaker policy"))
    monkeypatch.setattr(managed_settings, "_load_windows_registry_settings", fallback)
    loaded = managed_settings.load_minicode_managed_settings(tmp_path)
    assert loaded.present and not loaded.invalid and not loaded.settings
    fallback.assert_not_called()
