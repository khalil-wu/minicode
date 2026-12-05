from __future__ import annotations

import asyncio
import copy
import json
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi import FastAPI

from backend.api import _state
from backend.api.routes_skills import router
from backend.permissions.context import PermissionContext
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager
from backend.workspace import trust
from backend.ws.handler import WebSocketSession
from backend.ws.handlers.misc import handle_skills_list
from backend.ws.session_lifecycle import SessionLifecycle


def make_skill(root: Path, name: str) -> Path:
    (root / ".git").mkdir(parents=True)
    directory = root / ".minicode" / "skills" / name
    (directory / "agents").mkdir(parents=True)
    (directory / "SKILL.md").write_text(f"---\nname: {name}\ndescription: Owned skill\n---\nOwned instructions", encoding="utf-8")
    (directory / "agents" / "openai.yaml").write_text("interface:\n  icon_small: ./icon.svg\n", encoding="utf-8")
    (directory / "icon.svg").write_text(f'<svg xmlns="http://www.w3.org/2000/svg"><title>{name}</title></svg>', encoding="utf-8")
    return directory / "SKILL.md"


def test_agents_skill_roots_follow_the_configured_project_boundary(tmp_path, monkeypatch):
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack

    home = tmp_path / "home"
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "minicode-config"))
    monkeypatch.setattr("backend.skills.loader._get_managed_minicode_dir", lambda: tmp_path / "managed")
    monkeypatch.setattr(SkillLoader, "_plugin_search_dirs", lambda self, stack=None: [])

    def write(root: Path, name: str) -> Path:
        path = root / ".agents/skills" / name / "SKILL.md"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"---\nname: {name}\ndescription: {name} instructions\n---\nActual body", encoding="utf-8")
        return path

    user = write(home, "user-agents")
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    project = write(repo, "repo-agents")
    nested = write(repo / "sub", "nested-agents")
    outside = write(tmp_path, "outside-repo")
    cwd = repo / "sub" / "leaf"
    cwd.mkdir(parents=True)
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), {}),))
    loader = SkillLoader(cwd)
    loader._config_stack = stack
    paths = {meta.source_path for meta in loader.discover()}
    assert {user, project, nested} <= paths and outside not in paths
    assert SkillManager(loader).load_skill_payload("repo-agents", project)["content"].endswith("Actual body")

    plain = tmp_path / "plain"
    plain_cwd = plain / "child"
    plain_cwd.mkdir(parents=True)
    parent_skill = write(plain, "outside-unmarked-project")
    local_skill = write(plain_cwd, "inside-unmarked-project")
    loader = SkillLoader(plain_cwd)
    marker_stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), {"project_root_markers": [".project-marker"]}),))
    loader._config_stack = marker_stack
    paths = {meta.source_path for meta in loader.discover()}
    assert local_skill in paths and parent_skill not in paths
    (plain / ".project-marker").touch()
    loader = SkillLoader(plain_cwd)
    loader._config_stack = marker_stack
    assert parent_skill in {meta.source_path for meta in loader.discover()}


def test_explicit_projectless_skill_snapshot_clears_parent_project_scope(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "user-config"))
    root_a, root_b = tmp_path / "a", tmp_path / "b"
    make_skill(root_a, "owned-a")
    make_skill(root_b, "owned-b")
    manager = SkillManager(SkillLoader(root_a))
    assert "owned-a" in {skill["name"] for skill in manager.snapshot().list_all()}
    assert "owned-a" not in {skill["name"] for skill in manager.snapshot(None).list_all()}
    switched = {skill["name"] for skill in manager.snapshot(root_b).list_all()}
    assert "owned-b" in switched and "owned-a" not in switched
    assert "owned-a" in {skill["name"] for skill in manager.snapshot().list_all()}


@pytest.mark.asyncio
async def test_skill_asset_resolves_exact_skill_in_trusted_catalog_owner(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "user-config"))
    root_a, root_b = tmp_path / "a", tmp_path / "b"
    path_a, path_b = make_skill(root_a, "owned-a"), make_skill(root_b, "owned-b")
    manager = SkillManager(SkillLoader(root_a))
    manager.discover()
    monkeypatch.setattr(_state, "bootstrap", SimpleNamespace(skill_manager=manager))
    ledger = tmp_path / "trusted.json"
    ledger.write_text(json.dumps({"roots": [str(root_b)]}), encoding="utf-8")
    monkeypatch.setattr(trust, "TRUSTED_WORKSPACES_FILE", ledger)
    app = FastAPI()
    app.include_router(router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://local") as client:
        owned = await client.get("/api/skills/asset", params={"skill_path": str(path_b), "workspace_root": str(root_b)})
        assert owned.status_code == 200 and "owned-b" in owned.text
        missing_scope = await client.get("/api/skills/asset", params={"skill_path": str(path_b)})
        assert missing_scope.status_code == 404
        untrusted = await client.get("/api/skills/asset", params={"skill_path": str(path_a), "workspace_root": str(root_a)})
        assert untrusted.status_code == 403
        foreign = await client.get("/api/skills/asset", params={"skill_path": str(path_a), "workspace_root": str(root_b)})
        assert foreign.status_code == 404


def test_runtime_capability_payload_carries_producer_owner(tmp_path):
    catalog = [{"name": "owned", "path": str(tmp_path / "SKILL.md")}]
    owner = SimpleNamespace(
        active_conversation_id="scope-owner", session_id="scope-session",
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda: tmp_path),
        runtime_capability_snapshot=lambda **kwargs: {"skills": kwargs["skill_catalog"]},
    )
    payload = WebSocketSession.runtime_capabilities_payload(owner, skill_catalog=catalog)
    assert payload["conversation_id"] == "scope-owner"
    assert payload["workspace_root"] == str(tmp_path)
    assert payload["capabilities"]["skills"] == catalog


@pytest.mark.asyncio
async def test_model_capability_projection_skips_skill_discovery_and_sandbox_probe(tmp_path):
    from backend.tools.registry import ToolRegistry

    owner = SimpleNamespace(
        active_conversation_id="model-owner", session_id="model-session",
        config=object(),
        refresh_tool_registry_if_mcp_changed=Mock(), tool_registry=ToolRegistry(),
        permission_checker=None, permission_context=None, _mcp_registry_version_snapshot=0,
        runtime_toolset_policy=lambda _, **_kwargs: None,
        _llm_selection_payload=lambda **_: {"model": "chosen-model", "configured_reasoning_effort": "high"},
        _provider_capabilities_payload=lambda _selection=None: {"model": "chosen-model", "configured_reasoning_effort": "high"},
        send_payload=AsyncMock(),
    )
    lifecycle = SessionLifecycle(owner)
    lifecycle.workspace_root_for_conversation = lambda: tmp_path
    owner.session_lifecycle = lifecycle
    owner.runtime_capability_snapshot = lambda **kwargs: WebSocketSession.runtime_capability_snapshot(owner, **kwargs)
    owner.runtime_capabilities_payload = lambda **kwargs: WebSocketSession.runtime_capabilities_payload(owner, **kwargs)
    # The owner deliberately has no skill manager or command catalog. A model
    # choice needs its current tool policy, not workspace catalog discovery.
    await lifecycle.send_runtime_capabilities(source="llm.model.set", include_catalogs=False)
    payload = owner.send_payload.call_args.args[0]
    assert payload["conversation_id"] == "model-owner" and payload["workspace_root"] == str(tmp_path)
    assert payload["capabilities"]["provider_capabilities"] == {"model": "chosen-model", "configured_reasoning_effort": "high"}
    assert payload["capabilities"]["tools"] == [] and payload["capabilities"]["tool_views"] == []
    assert "skills" not in payload["capabilities"] and "composer_commands" not in payload["capabilities"]
    assert "skills" not in payload["capabilities"]["summary"]
    assert lifecycle.sandbox_capability_task is None


@pytest.mark.asyncio
async def test_skill_list_captures_workspace_before_slow_discovery(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "user-config"))
    root_a, root_b = tmp_path / "a", tmp_path / "b"
    make_skill(root_a, "owned-a")
    make_skill(root_b, "owned-b")
    started, release = threading.Event(), threading.Event()

    class HeldManager(SkillManager):
        def snapshot(self, project_root=None):
            started.set()
            release.wait(5)
            return super().snapshot(project_root)

    messages = []
    owner = SimpleNamespace(active_conversation_id="same-owner", root=root_a, skill_manager=HeldManager(SkillLoader(root_a)))
    owner.conversation_repo = SimpleNamespace(get_conversation_summary=lambda _: SimpleNamespace(workspace_root=str(owner.root), worktree_path=""))
    owner.session_lifecycle = SimpleNamespace(workspace_root=root_a, current_workspace_root=lambda: owner.root)
    owner.resolve_requested_workspace = lambda _: owner.root

    async def send(payload, **kwargs):
        messages.append(copy.deepcopy(payload))

    owner.send_payload = send
    owner.send_event = send
    task = asyncio.create_task(handle_skills_list(owner, {"conversation_id": "same-owner", "workspace_root": str(root_a)}))
    while not started.is_set():
        await asyncio.sleep(0.001)
    owner.root = root_b
    release.set()
    await asyncio.wait_for(task, 8)
    payload = next(message for message in messages if isinstance(message, dict) and message.get("type") == "skills.list")
    assert payload["workspace_root"] == str(root_a)
    assert "owned-a" in {skill["name"] for skill in payload["skills"]}
    assert "owned-b" not in {skill["name"] for skill in payload["skills"]}


@pytest.mark.asyncio
async def test_old_sandbox_probe_never_publishes_as_new_workspace(tmp_path, monkeypatch):
    started, release = threading.Event(), threading.Event()
    root_a, root_b = tmp_path / "a", tmp_path / "b"
    root_a.mkdir()
    root_b.mkdir()
    owner = SimpleNamespace(session_id="scope-session", active_conversation_id="same-owner", root=root_a,
                            permission_context=PermissionContext(mode="bypass"), skill_manager=None, is_connected=False, config=object())
    lifecycle = SessionLifecycle(owner)
    lifecycle.workspace_root_for_conversation = lambda: owner.root
    messages = []

    def probe(workspace, permission):
        started.set()
        release.wait(5)
        return {"probe_workspace": str(workspace)}

    def payload(*, source, **kwargs):
        return {"workspace_root": str(owner.root), "probe": copy.deepcopy(lifecycle.sandbox_capability_payload)}

    async def send(message, **kwargs):
        messages.append(message)

    monkeypatch.setattr("backend.ws.session_lifecycle.sandbox_capability_for_context", probe)
    owner.runtime_capabilities_payload, owner.send_payload = payload, send
    first = asyncio.create_task(lifecycle.send_runtime_capabilities(source="test"))
    while not started.is_set():
        await asyncio.sleep(0.001)
    owner.root = root_b
    lifecycle.sandbox_capability_payload = None
    await lifecycle.send_runtime_capabilities(source="workspace.activate")
    release.set()
    await asyncio.wait_for(first, 8)
    probe_task = lifecycle.sandbox_capability_task
    published = asyncio.Event()
    probe_task.add_done_callback(lambda _task: published.set())
    await asyncio.wait_for(probe_task, 8)
    await asyncio.wait_for(published.wait(), 8)
    assert lifecycle.sandbox_capability_payload == {"probe_workspace": str(root_b)}
    assert not any(message["workspace_root"] == str(root_b) and message["probe"] == {"probe_workspace": str(root_a)} for message in messages)


@pytest.mark.asyncio
async def test_completed_sandbox_probe_publishes_permission_without_rebuilding_catalogs(tmp_path):
    permission = {"mode": "auto", "sandbox_status": {"probe_status": "ready", "backend_available": True}}
    owner = SimpleNamespace(session_id="probe-session", active_conversation_id="probe-owner",
        permission_context=PermissionContext(mode="auto"), send_payload=AsyncMock(),
        _runtime_permission_payload=Mock(return_value=permission), runtime_capabilities_payload=Mock(),
        skill_manager=SimpleNamespace(snapshot=Mock()))
    lifecycle = SessionLifecycle(owner)
    lifecycle.workspace_root_for_conversation = lambda: tmp_path
    lifecycle._sandbox_capability_scope = lifecycle._current_sandbox_capability_scope()
    lifecycle._sandbox_capability_payload = permission["sandbox_status"]
    await lifecycle.send_runtime_capabilities(source="sandbox.probe")
    payload = owner.send_payload.call_args.args[0]
    assert payload["conversation_id"] == "probe-owner" and payload["workspace_root"] == str(tmp_path)
    assert payload["capabilities"] == {"permission": permission}
    owner.runtime_capabilities_payload.assert_not_called()
    owner.skill_manager.snapshot.assert_not_called()


def test_skl04_skl05_skl09_builtin_skills_root_order_hidden_dirs_and_curated_catalog(tmp_path, monkeypatch):
    import re
    import subprocess
    import sys
    from backend.config import PROJECT_ROOT
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
    from backend.skills.marketplace import (
        bundled_skill_detail,
        bundled_skills_marketplace,
        install_marketplace_skill,
    )

    # 1. SKL-05: Search root order (workspace -> user -> builtin -> managed) and hidden directory skipping.
    home = tmp_path / "home"
    config_home = tmp_path / "minicode-config"
    managed_home = tmp_path / "managed"
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(config_home))
    monkeypatch.setattr("backend.skills.loader._get_managed_minicode_dir", lambda: managed_home)
    monkeypatch.setattr(SkillLoader, "_plugin_search_dirs", lambda self, stack=None: [])

    loader = SkillLoader(repo)
    loader._config_stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), {}),))
    search_dirs = loader._search_dirs()
    levels = [level for level, _path in search_dirs]
    assert levels.index("workspace") < levels.index("user") < levels.index("builtin") < levels.index("managed")
    assert ("builtin", config_home / "skills" / ".bundled") in search_dirs

    # Hidden dirs under user/workspace roots (.venv, .backup, .cache, .old) are skipped,
    # while explicit .bundled root discovers non-hidden bundled skills as builtin.
    for hidden in (".venv", ".backup", ".cache", ".old"):
        hidden_skill = config_home / "skills" / hidden / "leaked" / "SKILL.md"
        hidden_skill.parent.mkdir(parents=True, exist_ok=True)
        hidden_skill.write_text(f"---\nname: leaked-{hidden[1:]}\ndescription: Should be skipped\n---\nBody\n", encoding="utf-8")
    bundled_skill = config_home / "skills" / ".bundled" / "demo-bundled" / "SKILL.md"
    bundled_skill.parent.mkdir(parents=True, exist_ok=True)
    bundled_skill.write_text("---\nname: demo-bundled\ndescription: Bundled skill\n---\nBody\n", encoding="utf-8")
    discovered = loader.discover()
    names = {meta.name: meta for meta in discovered}
    assert "demo-bundled" in names and names["demo-bundled"].source_level == "builtin"
    for hidden in ("leaked-venv", "leaked-backup", "leaked-cache", "leaked-old"):
        assert hidden not in names

    # 2. SKL-05: Public catalog excludes conflicting Codex v1 hatch-pet while keeping file on disk.
    marketplace = bundled_skills_marketplace()
    assert all(item["name"] != "hatch-pet" for item in marketplace["skills"])
    with pytest.raises(KeyError):
        bundled_skill_detail("hatch-pet")
    with pytest.raises(ValueError, match="built-in bundle"):
        asyncio.run(install_marketplace_skill("hatch-pet", skills_dir=tmp_path / "inst"))

    # 3. SKL-04: All 5 core built-in skills discovered with real icons, metadata, and working scripts.
    for required_name in ("skill-creator", "plugin-creator", "code-review", "verify", "skill-installer"):
        assert required_name in names and names[required_name].source_level == "builtin"
    assert names["skill-creator"].icon.endswith("skill-creator-small.svg")
    assert names["skill-creator"].icon_large.endswith("skill-creator.png")
    assert names["plugin-creator"].icon.endswith("plugin-creator-small.svg")
    assert names["plugin-creator"].icon_large.endswith("plugin-creator.png")
    assert names["skill-installer"].icon.endswith("skill-installer-small.svg")
    assert names["skill-installer"].icon_large.endswith("skill-installer.png")
    assert names["code-review"].allow_implicit_invocation is False
    assert "$code-review" in names["code-review"].default_prompt
    assert "$verify" in names["verify"].default_prompt

    # Verify skill-creator scripts & plugin-creator validate_plugin.py run end-to-end offline.
    init_res = subprocess.run(
        [sys.executable, str(PROJECT_ROOT / "skills/skill-creator/scripts/init_skill.py"), "probe-skill", "--path", str(tmp_path)],
        capture_output=True, text=True, check=True,
    )
    assert "initialized successfully" in init_res.stdout
    probe_dir = tmp_path / "probe-skill"
    (probe_dir / "SKILL.md").write_text("---\nname: probe-skill\ndescription: Valid probe skill.\n---\nBody\n", encoding="utf-8")
    val_res = subprocess.run(
        [sys.executable, str(PROJECT_ROOT / "skills/skill-creator/scripts/quick_validate.py"), str(probe_dir)],
        capture_output=True, text=True, check=True,
    )
    assert "Skill is valid!" in val_res.stdout

    plugin_dir = tmp_path / "sample-plugin"
    (plugin_dir / ".minicode-plugin").mkdir(parents=True)
    (plugin_dir / ".minicode-plugin" / "plugin.json").write_text(
        json.dumps({"name": "sample-plugin", "version": "0.1.0", "description": "Valid plugin"}),
        encoding="utf-8",
    )
    plugin_res = subprocess.run(
        [sys.executable, str(PROJECT_ROOT / "skills/plugin-creator/scripts/validate_plugin.py"), str(plugin_dir)],
        capture_output=True, text=True, check=True,
    )
    assert plugin_res.stdout.strip().startswith("Plugin validation passed: ")

    # 4. SKL-09: Curated offline previews have zero broken relative Markdown links and zero $CODEX_HOME hardcodes.
    curated_root = PROJECT_ROOT / "backend" / "skills" / "curated"
    rel_link_re = re.compile(
        r"\[[^\]]*\]\(((?:\./|\.\./[a-z0-9-]+/)?(?:references|scripts|assets)/[^)]+|\.\./[a-z0-9-]+/SKILL\.md)\)"
    )
    codex_home_re = re.compile(r"(?:\$\{?CODEX_HOME\}?|\$HOME/\.codex)")
    for skill_md in curated_root.glob("*/SKILL.md"):
        if skill_md.parent.name == "hatch-pet":
            continue
        content = skill_md.read_text(encoding="utf-8")
        assert not rel_link_re.search(content), f"Broken relative link in {skill_md}"
        assert not codex_home_re.search(content), f"Stale CODEX_HOME in {skill_md}"
    onboard_text = (curated_root / "onboard-new-user" / "SKILL.md").read_text(encoding="utf-8")
    assert "Codex" not in onboard_text and "MiniCode" in onboard_text
