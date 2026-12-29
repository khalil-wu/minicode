import pytest

from backend.agent import instruction_discovery as discovery


@pytest.fixture
def instruction_roots(tmp_path, monkeypatch):
    monkeypatch.setattr(discovery, '_get_managed_minicode_dir', lambda: tmp_path / 'managed')
    monkeypatch.setattr(discovery, 'get_minicode_config_home_dir', lambda: tmp_path / 'user')
    discovery.clear_guideline_cache()
    yield tmp_path
    discovery.clear_guideline_cache()
