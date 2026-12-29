from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from websockets.exceptions import InvalidURI

from backend.environments import EnvironmentManager, ExecutorProtocolError, load_environment_snapshot
from backend.tests.support.environment_peer import configure, configure_remote


@pytest.mark.parametrize("value,expected", [(None, (True, "local")), ("none", (False, None)),
    (" NONE ", (False, None)), ("ws://127.0.0.1:1", (False, "remote"))])
def test_missing_file_only_uses_source_default_provider(tmp_path, value, expected):
    snapshot = load_environment_snapshot(tmp_path, environ={} if value is None else {"CODEX_EXEC_SERVER_URL": value})
    assert (snapshot.include_local, snapshot.default_environment_id) == expected


def test_toml_snapshot_scope_required_skills_and_relative_launcher_cwd(tmp_path):
    (tmp_path / "environments.toml").write_text('''default="none"
include_local=true
[[environments]]
id="build"
program="python"
args=["-u"]
cwd="workspace"
[environments.env]
LANG="C.UTF-8"
[environments.skills]
required=["exact-skill-name"]
''')
    snapshot = load_environment_snapshot(tmp_path, environ={"CODEX_EXEC_SERVER_URL": "ws://ignored"})
    assert snapshot.default_environment_id is None and snapshot.include_local
    spec = snapshot.environments[0]
    assert spec.cwd == tmp_path / "workspace"
    assert spec.required_skills == ("exact-skill-name",) and spec.env == {"LANG": "C.UTF-8"}


def test_remote_launcher_preserves_unicode_arguments_and_environment(tmp_path):
    label = "工作区🚀"
    configure_remote(tmp_path, {"program": "python", "args": ["-m", label], "env": {"PROJECT": label}})
    snapshot = load_environment_snapshot(tmp_path)
    assert snapshot.default_environment_id == "remote" and not snapshot.include_local
    spec, = snapshot.environments
    assert spec.args == ("-m", label)
    assert spec.env == {"PROJECT": label}


@pytest.mark.parametrize("entry", [
    {"id": "local", "program": "python"}, {"id": "none", "program": "python"},
    {"id": "bad space", "program": "python"}, {"id": "test", "program": "python", "url": "ws://localhost:1"},
    {"id": "test", "url": "ws://localhost:1", "args": []},
    {"id": "test", "program": "python", "auth_bearer_token": "private"},
    {"id": "test", "url": "ws://example.com:1", "auth_bearer_token": "private"},
    {"id": "test", "program": "python", "invented": True},
])
def test_source_configuration_rejects_invalid_entries(tmp_path, entry):
    configure(tmp_path, [entry])
    with pytest.raises(ExecutorProtocolError):
        load_environment_snapshot(tmp_path)


def test_invalid_present_file_does_not_fall_back_to_environment(tmp_path):
    (tmp_path / "environments.toml").write_text("broken=[")
    with pytest.raises(ValueError):
        load_environment_snapshot(tmp_path, environ={"CODEX_EXEC_SERVER_URL": "ws://localhost:1"})


@pytest.mark.asyncio
async def test_default_provider_invalid_url_is_a_real_connection_error_without_local_fallback(tmp_path):
    manager = EnvironmentManager(tmp_path, environ={"CODEX_EXEC_SERVER_URL": "https://invalid-executor"})
    environment = manager.get_environment("remote")
    with pytest.raises(InvalidURI):
        await environment.info()
    assert (await manager.status("remote"))["status"] == "disconnected"
    assert manager.get_environment("local") is None
    await manager.close()


@pytest.mark.asyncio
async def test_explicit_local_is_registered_and_never_remote_failure_fallback(tmp_path):
    configure(tmp_path, [{"id": "test", "program": "nonexistent-executor-for-test"}], include_local=True)
    local = SimpleNamespace(info=AsyncMock(return_value={"actual": "host"}), close=AsyncMock(), filesystem=object(), process=object())
    manager = EnvironmentManager(tmp_path, local_backend=local)
    assert (await manager.status("local"))["status"] == "ready"
    assert (await manager.status("test"))["status"] == "pending"
    assert (await manager.status("unknown"))["status"] == "unknown"
    with pytest.raises(OSError):
        await manager.get_environment("test").info()
    assert (await manager.status("test"))["status"] == "disconnected"
    assert manager.default_environment_id == "test" and local.info.await_count == 0
    await manager.close()
