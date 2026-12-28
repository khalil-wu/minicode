from __future__ import annotations

import asyncio
import json
from typing import Any
from pathlib import Path
import copy

import pytest

from backend.services import mcp_service
from backend.mcp.manager import MCPServerManager, MCPServerState


class _Manager:
    def __init__(self) -> None:
        self.reloaded = 0
        self.registered: list[str] = []
        self.started: list[str] = []
        self.removed: list[str] = []

    def get_all_status(self) -> list[dict[str, Any]]:
        return [{
            "name": "docs",
            "status": "offline",
            "transport": "stdio",
            "phase": "stopped",
            "source": "user",
        }]

    async def reload_config(self) -> None:
        self.reloaded += 1

    def allows_user_server_install(self, _config: Any) -> bool:
        return True

    async def register_config(self, config: Any) -> None:
        self.registered.append(config.name)

    async def start_server(self, config: Any) -> None:
        self.started.append(config.name)

    async def remove_server(self, name: str) -> None:
        self.removed.append(name)


def _install_memory_config(monkeypatch, data: dict[str, Any]) -> dict[str, Any]:
    memory = {"data": data, "writes": 0}

    def read_mcp_config() -> dict[str, Any]:
        return {"content": json.dumps(memory["data"])}

    def write_mcp_config(content: str, _path: Any) -> dict[str, Any]:
        memory["data"] = json.loads(content)
        memory["writes"] += 1
        return {"saved": True}

    monkeypatch.setattr(mcp_service.config_file_mod, "read_mcp_config", read_mcp_config)
    monkeypatch.setattr(mcp_service.config_file_mod, "write_mcp_config", write_mcp_config)
    return memory


async def _noop_hook(**_kwargs: Any) -> None:
    return None


def test_skill_mcp_install_writes_one_approved_batch_without_overwriting_existing(monkeypatch) -> None:
    memory = _install_memory_config(monkeypatch, {"servers": {"existing": {"transport": "stdio", "command": "python"}}})
    manager = _Manager()
    candidates = [
        {"name": "docs", "transport": "http", "url": "https://docs.example.test/mcp", "auto_start": True},
        {"name": "local", "transport": "stdio", "command": "python", "args": [], "auto_start": True},
    ]

    installed = asyncio.run(mcp_service.install_skill_mcp_servers(
        manager, candidates, config_change_hook=_noop_hook,
    ))

    assert installed == ["docs", "local"]
    assert manager.reloaded == 1
    assert set(memory["data"]["servers"]) == {"existing", "docs", "local"}
    assert memory["data"]["servers"]["docs"]["url"] == "https://docs.example.test/mcp"
    with pytest.raises(mcp_service.MCPServiceError, match="already configured"):
        asyncio.run(mcp_service.install_skill_mcp_servers(
            manager, [candidates[0]], config_change_hook=_noop_hook,
        ))
    assert manager.reloaded == 1
    manager.allows_user_server_install = lambda _config: False
    with pytest.raises(mcp_service.MCPServiceError, match="blocked by managed policy"):
        asyncio.run(mcp_service.install_skill_mcp_servers(
            manager, [{"name": "blocked", "transport": "stdio", "command": "python"}],
            config_change_hook=_noop_hook,
        ))
    assert "blocked" not in memory["data"]["servers"]


def test_mcp_status_includes_editable_config_without_resolving_pass_through(monkeypatch) -> None:
    _install_memory_config(monkeypatch, {
        "servers": {
            "docs": {
                "transport": "stdio",
                "command": "node",
                "args": ["server.js"],
                "cwd": "tools/docs",
                "env": {"TOKEN": "fixed"},
                "env_vars": [{"name": "USERPROFILE", "source": "local"}],
                "auto_start": False,
            }
        }
    })

    status = mcp_service.get_mcp_status(_Manager())[0]

    assert status["editable"] is True
    assert status["command"] == "node"
    assert status["args"] == ["server.js"]
    assert status["cwd"] == "tools/docs"
    assert status["env"] == {"TOKEN": "fixed"}
    assert status["env_vars"] == [{"name": "USERPROFILE", "source": "local"}]
    assert status["auto_start"] is False


def test_update_mcp_server_round_trips_structured_settings(monkeypatch) -> None:
    memory = _install_memory_config(monkeypatch, {
        "servers": {"docs": {"transport": "stdio", "command": "python", "args": []}}
    })
    manager = _Manager()

    asyncio.run(mcp_service.update_mcp_server(
        manager,
        {
            "original_name": "docs",
            "name": "docs",
            "transport": "stdio",
            "command": "node",
            "args": ["server.js"],
            "cwd": "tools/docs",
            "env": {"TOKEN": "fixed"},
            "env_vars": [{"name": "USERPROFILE", "source": "local"}],
            "auto_start": False,
        },
        config_change_hook=_noop_hook,
    ))

    saved = memory["data"]["servers"]["docs"]
    assert saved == {
        "transport": "stdio",
        "command": "node",
        "args": ["server.js"],
        "auto_start": False,
        "env": {"TOKEN": "fixed"},
        "cwd": "tools/docs",
        "env_vars": [{"name": "USERPROFILE", "source": "local"}],
    }
    assert manager.reloaded == 1


def test_toggle_mcp_server_updates_enabled_without_changing_auto_start(monkeypatch) -> None:
    memory = _install_memory_config(monkeypatch, {
        "servers": {"docs": {"transport": "stdio", "command": "node", "args": [], "auto_start": False}}
    })
    manager = _Manager()

    asyncio.run(mcp_service.toggle_mcp_server(
        manager,
        "docs",
        True,
        config_change_hook=_noop_hook,
    ))

    assert memory["data"]["servers"]["docs"]["enabled"] is True
    assert memory["data"]["servers"]["docs"]["auto_start"] is False
    assert manager.reloaded == 1


def test_renaming_to_an_existing_server_preserves_both_configurations(monkeypatch) -> None:
    original = {"servers": {
        "docs": {"transport": "stdio", "command": "node", "args": ["docs.js"]},
        "existing": {"transport": "stdio", "command": "node", "args": ["existing.js"]},
    }}
    memory = _install_memory_config(monkeypatch, copy.deepcopy(original))
    manager = _Manager()

    with pytest.raises(mcp_service.MCPServiceError, match="already exists"):
        asyncio.run(mcp_service.update_mcp_server(manager, {
            "original_name": "docs", "name": "existing", "transport": "stdio",
            "command": "node", "args": ["docs.js"],
        }, config_change_hook=_noop_hook))

    assert memory["data"] == original
    assert manager.removed == []
    assert manager.reloaded == 0


def test_renaming_to_an_available_name_preserves_unrelated_servers(monkeypatch) -> None:
    other = {"transport": "stdio", "command": "node", "args": ["other.js"]}
    memory = _install_memory_config(monkeypatch, {"servers": {
        "docs": {"transport": "stdio", "command": "node", "args": ["docs.js"]},
        "other": other,
    }})
    manager = _Manager()

    asyncio.run(mcp_service.update_mcp_server(manager, {
        "original_name": "docs", "name": "renamed", "transport": "stdio",
        "command": "node", "args": ["docs.js"],
    }, config_change_hook=_noop_hook))

    assert "docs" not in memory["data"]["servers"]
    assert memory["data"]["servers"]["renamed"]["args"] == ["docs.js"]
    assert memory["data"]["servers"]["other"] == other
    assert manager.removed == ["docs"]
    assert manager.reloaded == 1



def test_mcp_status_preserves_effective_policy_enablement(monkeypatch) -> None:
    memory = _install_memory_config(monkeypatch, {"servers": {
        "docs": {"transport": "stdio", "command": "node", "enabled": True}
    }})
    manager = _Manager()
    manager.get_all_status = lambda: [{
        "name": "docs", "source": "user", "status": "disabled", "phase": "disabled",
        "enabled": False, "disabled_reason": "blocked by the managed allowlist",
    }]

    status = mcp_service.get_mcp_status(manager)[0]

    assert status["enabled"] is False
    assert status["disabled_reason"] == "blocked by the managed allowlist"
    assert status["editable"] is True
    assert memory["data"]["servers"]["docs"]["enabled"] is True


def test_selected_fields_preserve_the_latest_hidden_and_unrelated_configuration(monkeypatch) -> None:
    original = {
        "transport": "http", "url": "https://docs.example.test/old", "auto_start": True,
        "enabled": True, "headers_helper": "old-helper",
        "oauth": {"client_id": "old-client", "callback_port": 4101},
        "startup_timeout_sec": 10, "tool_timeout_sec": 20, "required": False,
        "tools": {"read": {"approval_mode": "auto"}},
    }
    latest = {
        **original, "auto_start": False, "enabled": False, "headers_helper": "new-helper",
        "oauth": {"client_id": "new-client", "callback_port": 4202},
        "startup_timeout_sec": 30, "tool_timeout_sec": 40, "required": True,
        "startup_readiness": "catalog", "docs_url": "https://docs.example.test/setup",
        "tools": {"read": {"approval_mode": "prompt", "output_token_limit": 800}},
    }
    other = {"transport": "stdio", "command": "python", "args": ["other.py"]}
    memory = _install_memory_config(monkeypatch, {"servers": {"docs": copy.deepcopy(latest), "other": other}})
    manager = _Manager()

    asyncio.run(mcp_service.update_mcp_server(manager, {
        **original, "name": "docs", "original_name": "docs",
        "url": "  https://docs.example.test/new  ",
        "changed_fields": ["url"], "previous_config": original,
    }, config_change_hook=_noop_hook))

    assert memory["data"]["servers"]["docs"] == {**latest, "url": "  https://docs.example.test/new  "}
    assert memory["data"]["servers"]["other"] == other
    assert memory["writes"] == 1
    assert manager.reloaded == 1


@pytest.mark.parametrize("field", ["env", "headers", "env_http_headers"])
def test_concurrent_record_edits_merge_only_changed_keys_under_the_mutation_lock(monkeypatch, field) -> None:
    transport = "stdio" if field == "env" else "http"
    endpoint = {"command": "node", "args": []} if transport == "stdio" else {"url": "https://docs.example.test/mcp"}
    original_record = {"keep": "base", "edit": "old", "delete": "old"}
    original = {"transport": transport, **endpoint, "auto_start": True, field: original_record}
    memory = _install_memory_config(monkeypatch, {"servers": {"docs": copy.deepcopy(original)}})
    manager = _Manager()

    async def exercise() -> None:
        monkeypatch.setattr(mcp_service, "_MCP_CONFIG_MUTATION_LOCK", asyncio.Lock())
        entered = asyncio.Event()
        release = asyncio.Event()
        hook_calls = 0

        async def hook(**_kwargs: Any) -> None:
            nonlocal hook_calls
            hook_calls += 1
            if hook_calls == 1:
                entered.set()
                await release.wait()

        first = asyncio.create_task(mcp_service.update_mcp_server(manager, {
            **original, "name": "docs", "original_name": "docs", "auto_start": False,
            field: {**original_record, "keep": "concurrent", "later": "other"},
            "changed_fields": [field, "auto_start"], "previous_config": original,
        }, config_change_hook=hook))
        await entered.wait()
        second = asyncio.create_task(mcp_service.update_mcp_server(manager, {
            **original, "name": "docs", "original_name": "docs",
            field: {"keep": "base", "edit": "edited", "added": "value"},
            "changed_fields": [field], "previous_config": original,
        }, config_change_hook=hook))
        await asyncio.sleep(0)
        release.set()
        await asyncio.gather(first, second)
        assert hook_calls == 2

    asyncio.run(exercise())

    assert memory["data"]["servers"]["docs"][field] == {
        "keep": "concurrent", "edit": "edited", "later": "other", "added": "value",
    }
    assert memory["data"]["servers"]["docs"]["auto_start"] is False
    assert memory["writes"] == 2
    assert manager.reloaded == 2


@pytest.mark.parametrize("selected_fields", [False, True])
def test_unchanged_ordinary_update_skips_writing_hooks_and_reload(monkeypatch, selected_fields) -> None:
    original = {"transport": "stdio", "command": "node", "args": [""], "cwd": "  ", "auto_start": False}
    memory = _install_memory_config(monkeypatch, {"servers": {"docs": copy.deepcopy(original)}})
    manager = _Manager()
    hook_calls = []

    async def hook(**kwargs: Any) -> None:
        hook_calls.append(kwargs)

    payload = {**original, "original_name": "docs", "name": "docs"}
    if selected_fields:
        payload.update(changed_fields=["command"], previous_config=original)
    result = asyncio.run(mcp_service.update_mcp_server(manager, payload, config_change_hook=hook))

    assert result is None
    assert memory["data"]["servers"]["docs"] == original
    assert memory["writes"] == 0
    assert hook_calls == []
    assert manager.reloaded == 0


@pytest.mark.parametrize("operation", ["add", "update"])
def test_invalid_remote_edit_is_rejected_before_configuration_publication(monkeypatch, operation) -> None:
    original = {"servers": {"docs": {"transport": "http", "url": "https://docs.example.test/mcp"}}}
    memory = _install_memory_config(monkeypatch, copy.deepcopy(original))
    manager = _Manager()
    hook_calls = []

    async def hook(**kwargs: Any) -> None:
        hook_calls.append(kwargs)

    payload = {"name": "docs", "transport": "http", "url": "file:///invalid"}
    if operation == "update":
        payload.update(original_name="docs", changed_fields=["url"], previous_config=original["servers"]["docs"])
    invoke = mcp_service.add_mcp_server if operation == "add" else mcp_service.update_mcp_server
    with pytest.raises(mcp_service.MCPServiceError, match="URL scheme"):
        asyncio.run(invoke(manager, payload, config_change_hook=hook))

    assert memory["data"] == original
    assert memory["writes"] == 0
    assert hook_calls == []
    assert manager.reloaded == 0


@pytest.mark.parametrize("operation", ["add", "update"])
@pytest.mark.parametrize("transport", ["stdio", "http"])
def test_editor_literals_survive_actual_save_read_and_local_runtime_reload(monkeypatch, tmp_path: Path, operation, transport) -> None:
    config_path = tmp_path / "mcp.json"
    real_read = mcp_service.config_file_mod.read_mcp_config
    real_write = mcp_service.config_file_mod.write_mcp_config
    monkeypatch.setattr(mcp_service, "MCP_CONFIG_FILE", config_path)
    monkeypatch.setattr(mcp_service.config_file_mod, "read_mcp_config", lambda: real_read(config_path))
    monkeypatch.setattr("backend.runtime_env.vault_subprocess_env", lambda _key: {})

    class LocalReloadManager(MCPServerManager):
        def __init__(self) -> None:
            super().__init__(config_path=config_path, workspace_root=tmp_path)
            self.reloaded = 0

        async def reload_config(self) -> None:
            self.reloaded += 1
            self._servers = {
                config.name: MCPServerState(config=config)
                for config in self._load_local_configs()
            }

    manager = LocalReloadManager()
    if operation == "update":
        initial = {"transport": transport, "command": "node", "args": []} if transport == "stdio" else {
            "transport": transport, "url": "https://docs.example.test/old",
        }
        real_write(json.dumps({"servers": {"docs": initial}}), config_path)
    payload = {"name": "docs", "transport": transport}
    if transport == "stdio":
        payload.update(command="  node  ", args=["", "two words", "  --literal  "], cwd="  ", env={" KEY ": " value "})
    else:
        payload.update(url="  https://docs.example.test/mcp?key=literal  ", headers={"X-Key": " value "})
    if operation == "update":
        payload.update(original_name="docs", previous_config=initial, changed_fields=[
            field for field in payload if field not in {"name", "transport"}
        ])
    invoke = mcp_service.add_mcp_server if operation == "add" else mcp_service.update_mcp_server
    result = asyncio.run(invoke(manager, payload, config_change_hook=_noop_hook))

    saved = json.loads(config_path.read_text())["servers"]["docs"]
    reopened = json.loads(real_read(config_path)["content"])["servers"]["docs"]
    assert reopened == saved
    assert manager.reloaded == 1
    runtime = manager.get_server_config("docs")
    status = result[0]
    if transport == "stdio":
        for field in ("command", "args", "cwd", "env"):
            assert saved[field] == payload[field]
            assert status[field] == payload[field]
        assert runtime.command == payload["command"]
        assert runtime.args == payload["args"]
        assert runtime.cwd == str(tmp_path.resolve())
    else:
        assert saved["url"] == payload["url"]
        assert status["url"] == payload["url"]
        assert runtime.url == payload["url"].strip()
        assert saved["headers"] == payload["headers"]
    assert len(list(tmp_path.glob("mcp.json.*.bak"))) == (1 if operation == "update" else 0)
    assert not (tmp_path / "mcp_tokens.json").exists()


def test_restart_server_cleans_removed_and_disabled_configs(tmp_path: Path) -> None:
    from unittest.mock import AsyncMock
    from backend.mcp.manager import MCPServerConfig

    manager = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=tmp_path)
    active_cfg = MCPServerConfig(name="docs", transport="stdio", command="python", enabled=True)
    manager._servers["docs"] = MCPServerState(config=active_cfg)
    manager.stop_server = AsyncMock(return_value=True)
    manager.remove_server = AsyncMock()
    manager.register_config = AsyncMock()
    manager.start_server = AsyncMock()

    manager.load_config = lambda: []  # type: ignore[method-assign]
    with pytest.raises(ValueError, match="no longer configured"):
        asyncio.run(manager.restart_server("docs"))
    manager.remove_server.assert_awaited_once_with("docs")
    manager.start_server.assert_not_awaited()

    disabled_cfg = MCPServerConfig(
        name="docs",
        transport="stdio",
        command="python",
        enabled=False,
        disabled_reason="blocked by policy",
    )
    manager.load_config = lambda: [disabled_cfg]  # type: ignore[method-assign]
    with pytest.raises(ValueError, match="cannot restart: blocked by policy"):
        asyncio.run(manager.restart_server("docs"))
    manager.stop_server.assert_awaited_once_with("docs")
    manager.register_config.assert_awaited_once_with(disabled_cfg)
    manager.start_server.assert_not_awaited()

