from __future__ import annotations

import pytest

from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.config_requirements import ConfigRequirements
from backend.services.agent_config_settings_service import _settings_payload


@pytest.mark.parametrize("allowed", [False, True])
def test_agent_settings_projects_actual_appshot_requirement(tmp_path, allowed):
    stack = ConfigLayerStack(
        (ConfigLayer(ConfigLayerSource("user", file=str(tmp_path / "config.toml")), {}),),
        requirements=ConfigRequirements(raw={"allow_appshots": allowed}),
    )
    assert _settings_payload(stack)["requirements"]["allow_appshots"] is allowed


def test_unspecified_appshot_requirement_stays_unspecified(tmp_path):
    stack = ConfigLayerStack(
        (ConfigLayer(ConfigLayerSource("user", file=str(tmp_path / "config.toml")), {}),),
    )
    assert "allow_appshots" not in _settings_payload(stack)["requirements"]
