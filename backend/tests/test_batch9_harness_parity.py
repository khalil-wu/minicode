"""Batch 9 regression tests: context image omission, dynamic SETTINGS_FILE seams, and McpBoards lifecycle."""
from __future__ import annotations

import asyncio
import base64
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from PIL import Image
import pytest

import backend.config as backend_config
from backend.agent.context import ContextBuilder
from backend.agent.message_board_mcp import (
    MCP_CONTRIBUTOR_ID,
    MCP_SERVER_NAME,
    McpBoards,
)
from backend.agent.state import AgentState
from backend.feature_flags import FeatureFlags
from backend.llm.base import LLMMessage, ToolCallEvent
from backend.llm.capabilities import ProviderCapabilities
from backend.mcp.manager import MCPServerManager
from backend.services import hook_settings_service, pet_hatch_service, skills_api_service
from backend.tools.view_image import VIEW_IMAGE_INVALID_MESSAGE


def test_skills_api_service_resolves_settings_file_dynamically(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first = tmp_path / "first" / "settings.json"
    second = tmp_path / "second" / "settings.json"
    override = tmp_path / "override" / "settings.json"
    skill_path = (tmp_path / "skill" / "SKILL.md").resolve()
    skill_path.parent.mkdir(parents=True)
    skill_path.write_text("# skill\n", encoding="utf-8")

    hook_paths: list[str] = []
    saved_settings: list[dict[str, Any]] = []

    async def fake_hook(*, source: str, file_path: str):
        assert source == "user_settings"
        hook_paths.append(file_path)
        return SimpleNamespace(blocked=False, reason="")

    def fake_update(mutator):
        data = {
            "skills": {
                "config": [
                    {"path": "skill/SKILL.md", "enabled": False},
                ]
            }
        }
        mutator(data)
        saved_settings.append(data)
        return data

    class FakeSkillManager:
        def snapshot(self, *_args, **_kwargs):
            return SimpleNamespace(
                list_settings=lambda: [{"path": str(skill_path), "source_level": "user", "name": "s"}],
                list_all=lambda: [{"path": str(skill_path), "name": "s"}],
                discovery_errors=lambda: [],
            )

    monkeypatch.setattr(skills_api_service, "run_config_change_hook", fake_hook)
    monkeypatch.setattr(skills_api_service, "raise_if_config_change_blocked", lambda *_a, **_k: None)
    monkeypatch.setattr(skills_api_service, "_update_settings_json", fake_update)

    assert skills_api_service.SETTINGS_FILE is None
    monkeypatch.setattr(backend_config, "SETTINGS_FILE", first)
    assert skills_api_service._settings_file() == first
    asyncio.run(skills_api_service.update_skill_enabled(str(skill_path), True, skill_manager=FakeSkillManager()))

    monkeypatch.setattr(backend_config, "SETTINGS_FILE", second)
    assert skills_api_service._settings_file() == second
    asyncio.run(skills_api_service.update_skill_enabled(str(skill_path), False, skill_manager=FakeSkillManager()))

    # Relative path resolution uses the active settings_file.parent.
    rel_settings = tmp_path / "settings.json"
    monkeypatch.setattr(skills_api_service, "SETTINGS_FILE", rel_settings)
    assert skills_api_service._settings_file() == rel_settings
    asyncio.run(skills_api_service.update_skill_enabled(str(skill_path), True, skill_manager=FakeSkillManager()))

    assert hook_paths == [str(first), str(second), str(rel_settings)]
    # When settings_file is tmp_path/settings.json, relative "skill/SKILL.md" resolves to skill_path and is deduplicated.
    assert len(saved_settings[2]["skills"]["config"]) == 1
    assert saved_settings[2]["skills"]["config"][0] == {"path": str(skill_path), "enabled": True}
    # When settings_file is in tmp_path/first, "skill/SKILL.md" resolves elsewhere so original entry stays.
    assert len(saved_settings[0]["skills"]["config"]) == 2
    assert override != rel_settings


def test_hook_settings_service_resolves_settings_file_dynamically(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first = tmp_path / "first" / "settings.json"
    second = tmp_path / "second" / "settings.json"
    override = tmp_path / "override" / "settings.json"
    hook_paths: list[str] = []

    async def fake_hook(*, source: str, file_path: str):
        assert source == "user_settings"
        hook_paths.append(file_path)
        return SimpleNamespace(blocked=False, reason="")

    entry = {"key": "hook-1", "is_managed": False, "enabled": True, "current_hash": "abc", "source": "user"}
    monkeypatch.setattr(
        hook_settings_service,
        "_collect_hook_settings",
        lambda *_args, **_kwargs: ({"hooks": [entry], "warnings": [], "errors": [], "entries": []}, {}),
    )
    monkeypatch.setattr(hook_settings_service, "run_config_change_hook", fake_hook)
    monkeypatch.setattr(hook_settings_service, "raise_if_config_change_blocked", lambda *_a, **_k: None)
    monkeypatch.setattr(hook_settings_service, "_update_settings_json", lambda mutator: mutator({}))

    assert hook_settings_service.SETTINGS_FILE is None
    monkeypatch.setattr(backend_config, "SETTINGS_FILE", first)
    assert hook_settings_service._settings_file() == first
    asyncio.run(hook_settings_service.update_hook_settings([{"key": "hook-1", "enabled": True}]))

    monkeypatch.setattr(backend_config, "SETTINGS_FILE", second)
    assert hook_settings_service._settings_file() == second
    asyncio.run(hook_settings_service.update_hook_settings([{"key": "hook-1", "enabled": True}]))

    monkeypatch.setattr(hook_settings_service, "SETTINGS_FILE", override)
    assert hook_settings_service._settings_file() == override
    asyncio.run(hook_settings_service.update_hook_settings([{"key": "hook-1", "enabled": True}]))

    assert hook_paths == [str(first), str(second), str(override)]


def test_pet_hatch_service_resolves_settings_file_dynamically(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first = tmp_path / "first" / "settings.json"
    second = tmp_path / "second" / "settings.json"
    override = tmp_path / "override" / "settings.json"
    skill_dir = tmp_path / "hatch-pet"
    skill_file = (skill_dir / "SKILL.md").resolve()
    hook_paths: list[str] = []

    async def fake_hook(*, source: str, file_path: str):
        assert source == "user_settings"
        hook_paths.append(file_path)
        return SimpleNamespace(blocked=False, reason="")

    class FakeSkillManager:
        def snapshot(self, *_args, **_kwargs):
            return SimpleNamespace(list_all=lambda: [{"name": "hatch-pet", "path": str(skill_file)}])

    monkeypatch.setattr(pet_hatch_service, "get_image_generation_settings", lambda *_a, **_k: {"enabled": True})
    monkeypatch.setattr(pet_hatch_service, "load_config_layer_stack", lambda **_k: SimpleNamespace(effective_config=lambda: {}))
    monkeypatch.setattr(pet_hatch_service, "hatch_runtime", lambda: {"skill_directory": str(skill_dir)})
    monkeypatch.setattr(pet_hatch_service, "_sync_bundled_hatch_skill", lambda *_a, **_k: False)
    monkeypatch.setattr(pet_hatch_service, "run_config_change_hook", fake_hook)
    monkeypatch.setattr(pet_hatch_service, "raise_if_config_change_blocked", lambda *_a, **_k: None)
    monkeypatch.setattr(pet_hatch_service, "_update_settings_json", lambda mutator: mutator({}))

    # Root conftest.py:41 monkeypatches pet_hatch_service.SETTINGS_FILE via the compat seam;
    # verify that compat seam is active and also verify dynamic fallback when unset (None).
    conftest_override = pet_hatch_service.SETTINGS_FILE
    assert conftest_override is not None
    assert pet_hatch_service._settings_file() == Path(conftest_override)

    monkeypatch.setattr(pet_hatch_service, "SETTINGS_FILE", None)
    monkeypatch.setattr(backend_config, "SETTINGS_FILE", first)
    assert pet_hatch_service._settings_file() == first
    asyncio.run(pet_hatch_service.prepare_hatch_pet(FakeSkillManager()))

    monkeypatch.setattr(backend_config, "SETTINGS_FILE", second)
    assert pet_hatch_service._settings_file() == second
    asyncio.run(pet_hatch_service.prepare_hatch_pet(FakeSkillManager()))

    monkeypatch.setattr(pet_hatch_service, "SETTINGS_FILE", override)
    assert pet_hatch_service._settings_file() == override
    asyncio.run(pet_hatch_service.prepare_hatch_pet(FakeSkillManager()))

    assert hook_paths == [str(first), str(second), str(override)]


def test_context_invalid_image_omission_uses_view_image_invalid_message(tmp_path: Path) -> None:
    buf = BytesIO()
    Image.new("RGB", (4, 4), "navy").save(buf, format="PNG")
    valid_png = buf.getvalue()
    bad_b64 = base64.b64encode(b"NOT_AN_IMAGE").decode("ascii")

    builder = ContextBuilder(workspace_root=tmp_path)
    builder._llm = SimpleNamespace(capabilities=ProviderCapabilities(vision=True), model_id=lambda: "vision-model")
    builder.append_assistant_tool_calls([
        ToolCallEvent(id="call-img", name="read_file", arguments={"file_path": "a.png"}),
    ])
    builder._history_store.append(
        LLMMessage(
            role="tool",
            tool_call_id="call-img",
            name="read_file",
            content="tool output",
            images=[
                {"media_type": "image/png", "data": bad_b64},
                {"media_type": "image/png", "data": base64.b64encode(valid_png).decode("ascii")},
            ],
        )
    )
    rendered = builder._render_prompt_messages(AgentState(user_message="check", workspace_root=tmp_path), tmp_path)
    tool_msg = next(msg for msg in rendered if msg.tool_call_id == "call-img")
    assert len(tool_msg.images) == 1
    assert base64.b64decode(tool_msg.images[0]["data"]) == valid_png
    assert f"[{VIEW_IMAGE_INVALID_MESSAGE}]" in tool_msg.content
    assert "omitted invalid image" not in tool_msg.content


def test_mcp_manager_message_board_lifecycle_default_off_and_owned_teardown(tmp_path: Path) -> None:
    config_path = tmp_path / ".mcp.json"
    config_path.write_text("{}", encoding="utf-8")
    empty_snapshot = SimpleNamespace(plugins=(), enabled_plugins=(), payload={})

    async def run() -> None:
        # 1. Default OFF: no server, no socket, no contributor.
        mgr_default = MCPServerManager(config_path=config_path, workspace_root=tmp_path)
        assert mgr_default.message_board_mcp_enabled() is False
        assert (
            await mgr_default.bind_message_board_thread(
                tree_id="tree-off",
                caller_id="agent-off",
                handler=lambda *_: {"ok": True},
            )
            is None
        )
        assert mgr_default.message_board_mcp is None
        assert mgr_default.consume_message_board_mcp_refresh("agent-off") is False
        assert [c.name for c in mgr_default.load_config(plugin_snapshot=empty_snapshot)] == []

        # 2. Flag ON with manager-owned McpBoards: bind -> refresh -> load -> stop cleans up completely.
        mgr_on = MCPServerManager(
            config_path=config_path,
            workspace_root=tmp_path,
            feature_flags=FeatureFlags({"agent_message_board_mcp": True}),
        )
        assert mgr_on.message_board_mcp_enabled() is True
        server = await mgr_on.bind_message_board_thread(
            tree_id="tree-owned",
            caller_id="agent-1",
            handler=lambda *_: {"ok": True},
        )
        assert server is not None and server.is_running is True
        registry = mgr_on.message_board_mcp
        assert registry is not None and registry.active_server_count == 1
        assert registry.is_bound("agent-1") is True

        assert mgr_on.consume_message_board_mcp_refresh("agent-1") is True
        assert mgr_on.consume_message_board_mcp_refresh("agent-1") is False

        cfgs = {c.name: c for c in mgr_on.load_config(plugin_snapshot=empty_snapshot)}
        assert MCP_SERVER_NAME in cfgs
        assert cfgs[MCP_SERVER_NAME].source == MCP_CONTRIBUTOR_ID
        assert cfgs[MCP_SERVER_NAME].url == server.url

        # Stopping the sole bound thread closes listener, removes contributor, releases registry.
        assert await mgr_on.stop_message_board_thread("agent-1") is True
        assert await mgr_on.stop_message_board_thread("agent-1") is False
        assert server.is_running is False
        assert registry.active_server_count == 0
        assert registry.bound_caller_ids == ()
        assert mgr_on.message_board_mcp is None
        assert [c.name for c in mgr_on.load_config(plugin_snapshot=empty_snapshot)] == []

    asyncio.run(run())


def test_mcp_manager_shared_boards_and_idle_socket_teardown(tmp_path: Path) -> None:
    from urllib.parse import urlparse

    config_path = tmp_path / ".mcp.json"
    config_path.write_text("{}", encoding="utf-8")
    empty_snapshot = SimpleNamespace(plugins=(), enabled_plugins=(), payload={})

    async def run() -> None:
        shared = McpBoards()
        mgr_a = MCPServerManager(
            config_path=config_path,
            workspace_root=tmp_path,
            feature_flags=FeatureFlags({"agent_message_board_mcp": True}),
        )
        mgr_b = MCPServerManager(
            config_path=config_path,
            workspace_root=tmp_path,
            feature_flags=FeatureFlags({"agent_message_board_mcp": True}),
        )
        try:
            srv_a = await mgr_a.bind_message_board_thread(
                tree_id="shared-tree",
                caller_id="agent-a",
                handler=lambda *_: {"from": "a"},
                boards=shared,
            )
            srv_b = await mgr_b.bind_message_board_thread(
                tree_id="shared-tree",
                caller_id="agent-b",
                handler=lambda *_: {"from": "b"},
                boards=shared,
            )
            assert srv_a is srv_b
            assert shared.active_server_count == 1
            assert set(shared.bound_caller_ids) == {"agent-a", "agent-b"}

            # Binding to a different McpBoards instance while active is rejected.
            other = McpBoards()
            with pytest.raises(ValueError, match="different McpBoards"):
                await mgr_a.bind_message_board_thread(
                    tree_id="shared-tree",
                    caller_id="agent-a",
                    handler=lambda *_: {},
                    boards=other,
                )
            assert other.active_server_count == 0

            # Open an idle half-open TCP socket (no headers sent) to ensure teardown does not stall.
            parsed = urlparse(srv_a.url)
            _reader, writer = await asyncio.open_connection(parsed.hostname, parsed.port)
            try:
                await asyncio.sleep(0.02)
                # stop_all on mgr_a unbinds only agent-a; server remains live for agent-b.
                await mgr_a.stop_all()
                assert mgr_a.message_board_mcp is None
                assert shared.is_bound("agent-a") is False
                assert shared.is_bound("agent-b") is True
                assert srv_a.is_running is True
                assert [c.name for c in mgr_a.load_config(plugin_snapshot=empty_snapshot)] == []
                assert [c.name for c in mgr_b.load_config(plugin_snapshot=empty_snapshot)] == [MCP_SERVER_NAME]

                # stop_all on mgr_b drops last binding and closes server + idle socket promptly.
                await asyncio.wait_for(mgr_b.stop_all(), timeout=2.0)
                assert mgr_b.message_board_mcp is None
                assert shared.active_server_count == 0
                assert shared.bound_caller_ids == ()
                assert srv_a.is_running is False
            finally:
                writer.close()
                try:
                    await writer.wait_closed()
                except Exception:
                    pass
        finally:
            await shared.aclose()

    asyncio.run(run())


def test_mcp_manager_bind_failure_cleans_up_owned_boards(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config_path = tmp_path / ".mcp.json"
    config_path.write_text("{}", encoding="utf-8")

    async def boom(*_args, **_kwargs):
        raise RuntimeError("open failed")

    monkeypatch.setattr(McpBoards, "open", boom)

    async def run() -> None:
        mgr = MCPServerManager(
            config_path=config_path,
            workspace_root=tmp_path,
            feature_flags=FeatureFlags({"agent_message_board_mcp": True}),
        )
        with pytest.raises(RuntimeError, match="open failed"):
            await mgr.bind_message_board_thread(
                tree_id="t",
                caller_id="c",
                handler=lambda *_: {},
            )
        assert mgr.message_board_mcp is None

    asyncio.run(run())
