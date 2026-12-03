from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.conversations.public_projection import project_public_tool_call as project_tool_call
from backend.memory.pollution import (
    fork_memory_state,
    pollution_sources_from_tool_calls,
    pollution_sources_from_transcript,
)
from backend.skills.cloud_catalog import (
    CODEX_APPS_MCP_SERVER_NAME,
    MAX_SKILL_RESOURCE_CONTENT_BYTES,
    CloudResourceCache,
    CloudSkillState,
    FrozenCloudSkillProvider,
    SelectedPluginInfo,
    SelectedPluginSnapshot,
    SkillAuthority,
    SkillCatalog,
    SkillCatalogAliases,
    SkillCatalogEntry,
    SkillProviderError,
    SkillReadResult,
    UnifiedSkillCatalog,
    apply_plugin_denials,
    merge_catalogs,
)
from backend.skills.config import skills_configuration_from_stack
from backend.skills.environment_catalog import (
    ExecutorCapabilityRoot,
    ExecutorRootDiscovery,
    ExecutorSkillCatalog,
)
from backend.skills.executor import SkillExecutor
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager
from backend.tools.registry import ToolRegistry
from backend.tools.skill_tools import (
    InstallationsSkillTool,
    ListSkillsTool,
    ReadSkillTool,
    bind_skill_tools,
)
from backend.workspace.executor_local_fs import LocalExecutorFileSystem


def _snapshot_payload(skills: list[dict]) -> dict:
    return {"skills": skills}


def _make_cloud_skill(
    *,
    slug: str = "deploy-helper",
    name: str = "deploy-helper",
    description: str = "Deploy cloud helper",
    alias_root: str = "skill://cloud-org",
    prompt_visible: bool = True,
    extra_resources: dict[str, str] | None = None,
) -> dict:
    pkg = f"{alias_root}/{slug}"
    main = f"{pkg}/SKILL.md"
    resources = {main: f"# {name}\nCloud instructions for {slug}."}
    if extra_resources:
        resources.update(extra_resources)
    return {
        "package": pkg,
        "name": name,
        "description": description,
        "alias_root": alias_root,
        "main_resource": main,
        "prompt_visible": prompt_visible,
        "resources": resources,
    }


def _make_executor_catalog(
    tmp_path: Path,
    *,
    skill_name: str = "exec-tool",
    description: str = "Executor tool skill",
    body: str = "Executor body text.",
    authority_id: str = "exec-auth-1",
    environment_id: str = "env-remote-1",
    plugin_id: str | None = None,
    remote_plugin_id: str | None = None,
) -> ExecutorSkillCatalog:
    skills_root = tmp_path / f"skills-{authority_id}"
    pkg_dir = skills_root / skill_name
    pkg_dir.mkdir(parents=True, exist_ok=True)
    doc = f"---\nname: {skill_name}\ndescription: {description}\n---\n{body}\n"
    (pkg_dir / "SKILL.md").write_text(doc, encoding="utf-8")
    (pkg_dir / "helper.txt").write_text("executor helper resource", encoding="utf-8")
    fs = LocalExecutorFileSystem()
    root = ExecutorCapabilityRoot(
        authority_id,
        environment_id,
        skills_root.as_uri(),
        SimpleNamespace(filesystem=fs),
        None,
        "macos",
        True,
        False,
    )
    discovery = ExecutorRootDiscovery(
        root,
        {"skills": [{"instructions": {"path": (pkg_dir / "SKILL.md").as_uri(), "contents": doc}}]},
    )
    catalog = ExecutorSkillCatalog((discovery,))
    if plugin_id is not None or remote_plugin_id is not None:
        from dataclasses import replace

        catalog.entries = [
            replace(entry, plugin_id=plugin_id, remote_plugin_id=remote_plugin_id)
            for entry in catalog.entries
        ]
    return catalog


# ---------------------------------------------------------------------------
# H-03.1: FrozenCloudSkillProvider offline snapshot contract
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_frozen_cloud_provider_loads_into_memory_and_survives_file_deletion(tmp_path: Path):
    snapshot_path = tmp_path / "cloud-skills.json"
    visible = _make_cloud_skill(
        slug="alpha",
        name="alpha",
        extra_resources={"skill://cloud-org/alpha/guide.md": "Guide contents"},
    )
    hidden = _make_cloud_skill(slug="secret", name="secret", prompt_visible=False)
    snapshot_path.write_text(json.dumps(_snapshot_payload([visible, hidden])), encoding="utf-8")

    provider = FrozenCloudSkillProvider.from_file(snapshot_path)
    assert provider.uses_mcp_resources is False

    # Delete the snapshot file; in-memory reads must still succeed without touching disk.
    snapshot_path.unlink()
    assert not snapshot_path.exists()

    catalog = await provider.list(include_cloud_skills=True)
    assert len(catalog.entries) == 2
    assert (await provider.list(include_cloud_skills=False)).entries == []

    cloud_auth = SkillAuthority("cloud", CODEX_APPS_MCP_SERVER_NAME)
    read_res = await provider.read(
        authority=cloud_auth,
        package="skill://cloud-org/alpha",
        resource="skill://cloud-org/alpha/guide.md",
    )
    assert read_res == SkillReadResult(
        resource="skill://cloud-org/alpha/guide.md",
        contents="Guide contents",
    )

    with pytest.raises(SkillProviderError, match="do not support search"):
        await provider.search("alpha")

    with pytest.raises(SkillProviderError, match="invalid frozen skill authority"):
        await provider.read(
            authority=SkillAuthority("executor", "env-1"),
            package="skill://cloud-org/alpha",
            resource="skill://cloud-org/alpha/SKILL.md",
        )


@pytest.mark.parametrize(
    "bad_payload,expected_match",
    [
        ({"skills": [], "extra": 1}, "only 'skills'"),
        (
            {"skills": [{**_make_cloud_skill(), "unknown_field": True}]},
            "unexpected fields",
        ),
        (
            {"skills": [_make_cloud_skill(alias_root="https://example.com")]},
            "invalid skill package or resource",
        ),
        (
            {"skills": [{**_make_cloud_skill(), "name": "   "}]},
            "invalid skill package or resource",
        ),
        (
            {"skills": [{**_make_cloud_skill(), "main_resource": "skill://cloud-org/deploy-helper/MISSING.md"}]},
            "invalid skill package or resource",
        ),
        (
            {
                "skills": [
                    _make_cloud_skill(
                        extra_resources={"skill://cloud-org/deploy-helper/../escape.txt": "nope"}
                    )
                ]
            },
            "invalid skill package or resource",
        ),
        (
            {"skills": [_make_cloud_skill(slug="dup"), _make_cloud_skill(slug="dup")]},
            "duplicate skill package",
        ),
        (
            {
                "skills": [
                    _make_cloud_skill(
                        extra_resources={
                            "skill://cloud-org/deploy-helper/huge.txt": "a" * (MAX_SKILL_RESOURCE_CONTENT_BYTES + 1)
                        }
                    )
                ]
            },
            "invalid skill package or resource",
        ),
    ],
)
def test_frozen_cloud_provider_rejects_malformed_snapshots(bad_payload: dict, expected_match: str):
    with pytest.raises(SkillProviderError, match=expected_match):
        FrozenCloudSkillProvider.from_json(json.dumps(bad_payload))


# ---------------------------------------------------------------------------
# H-03.2: [cloud.skills].enabled config, local-env gate, read-time gating
# ---------------------------------------------------------------------------


def test_skills_configuration_parses_cloud_skills_enabled():
    default_stack = ConfigLayerStack(
        layers=(ConfigLayer(source=ConfigLayerSource(kind="user"), config={}),)
    )
    assert skills_configuration_from_stack(default_stack).cloud_enabled is True

    disabled_stack = ConfigLayerStack(
        layers=(
            ConfigLayer(
                source=ConfigLayerSource(kind="user"),
                config={"cloud": {"skills": {"enabled": False}}},
            ),
        )
    )
    assert skills_configuration_from_stack(disabled_stack).cloud_enabled is False

    bad_stack = ConfigLayerStack(
        layers=(
            ConfigLayer(
                source=ConfigLayerSource(kind="user"),
                config={"cloud": {"skills": {"enabled": "yes"}}},
            ),
        )
    )
    with pytest.raises(ValueError, match="cloud.skills.enabled must be a boolean"):
        skills_configuration_from_stack(bad_stack)


@pytest.mark.asyncio
async def test_cloud_skill_state_local_env_gate_and_live_toggle():
    provider = FrozenCloudSkillProvider.from_json(json.dumps(_snapshot_payload([_make_cloud_skill()])))

    # Local environment disables cloud availability for the whole thread.
    local_state = CloudSkillState(provider, cloud_skill_enabled=True, has_local_environment=True)
    assert local_state.cloud_skills_available is False
    assert local_state.cloud_skill_enabled is False
    await local_state.refresh_cloud_catalog(turn_id="t1")
    assert local_state.available_cloud_catalog() is None
    with pytest.raises(SkillProviderError, match="disabled"):
        await local_state.read_cloud_skill(
            authority=SkillAuthority("cloud", CODEX_APPS_MCP_SERVER_NAME),
            package="skill://cloud-org/deploy-helper",
            resource="skill://cloud-org/deploy-helper/SKILL.md",
        )

    # Non-local thread starts enabled, caches reads, then disables live and clears caches.
    cloud_state = CloudSkillState(provider, cloud_skill_enabled=True, has_local_environment=False)
    await cloud_state.refresh_cloud_catalog(turn_id="t1")
    assert cloud_state.available_cloud_catalog() is not None
    res = await cloud_state.read_cloud_skill(
        authority=SkillAuthority("cloud", CODEX_APPS_MCP_SERVER_NAME),
        package="skill://cloud-org/deploy-helper",
        resource="skill://cloud-org/deploy-helper/SKILL.md",
    )
    assert "Cloud instructions" in res.contents
    assert cloud_state.resource_cache.entry_count == 1

    cloud_state.set_cloud_skill_enabled(False)
    assert cloud_state.available_cloud_catalog() is None
    assert cloud_state.resource_cache.entry_count == 0
    with pytest.raises(SkillProviderError, match="disabled"):
        await cloud_state.read_cloud_skill(
            authority=SkillAuthority("cloud", CODEX_APPS_MCP_SERVER_NAME),
            package="skill://cloud-org/deploy-helper",
            resource="skill://cloud-org/deploy-helper/SKILL.md",
        )


# ---------------------------------------------------------------------------
# H-03.3: Auth/resource generation invalidation, partial fallback, bounded cache
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_cloud_cache_auth_generation_partial_fallback_and_resource_bounds():
    cloud_auth = SkillAuthority("cloud", CODEX_APPS_MCP_SERVER_NAME)
    auth_gen = {"value": "auth-1"}
    res_gen = {"value": "res-1"}
    list_calls = 0
    read_calls = 0
    mode = {"behavior": "complete"}

    class FakeCloudProvider:
        uses_mcp_resources = True

        async def list(self, *, include_cloud_skills: bool = True) -> SkillCatalog:
            nonlocal list_calls
            list_calls += 1
            if mode["behavior"] == "flip-auth-mid-list":
                auth_gen["value"] = "auth-2"
                return SkillCatalog(
                    entries=[
                        SkillCatalogEntry(
                            package="skill://org/stale",
                            authority=cloud_auth,
                            name="stale",
                            description="stale",
                            main_resource="skill://org/stale/SKILL.md",
                            alias_root="skill://org",
                        )
                    ]
                )
            if mode["behavior"] == "partial":
                return SkillCatalog(entries=[], is_partial=True, warnings=["temporary glitch"])
            return SkillCatalog(
                entries=[
                    SkillCatalogEntry(
                        package="skill://org/live",
                        authority=cloud_auth,
                        name="live",
                        description="live skill",
                        main_resource="skill://org/live/SKILL.md",
                        alias_root="skill://org",
                    )
                ]
            )

        async def read(self, *, authority: SkillAuthority, package: str, resource: str) -> SkillReadResult:
            nonlocal read_calls
            read_calls += 1
            if mode["behavior"] == "flip-auth-mid-read":
                auth_gen["value"] = "auth-3"
            return SkillReadResult(resource=resource, contents=f"body-{read_calls}")

    state = CloudSkillState(
        FakeCloudProvider(),
        cloud_skill_enabled=True,
        has_local_environment=False,
        auth_key_fn=lambda: auth_gen["value"],
        resource_key_fn=lambda: res_gen["value"],
    )

    # Initial complete refresh + cached read.
    await state.refresh_cloud_catalog(turn_id="t1")
    assert list_calls == 1
    first_read = await state.read_cloud_skill(
        authority=cloud_auth,
        package="skill://org/live",
        resource="skill://org/live/SKILL.md",
    )
    second_read = await state.read_cloud_skill(
        authority=cloud_auth,
        package="skill://org/live",
        resource="skill://org/live/SKILL.md",
    )
    assert first_read == second_read
    assert read_calls == 1

    # Partial refresh retains previous complete entries with is_partial=True and preserves resource cache.
    res_gen["value"] = "res-2"
    mode["behavior"] = "partial"
    await state.refresh_cloud_catalog(turn_id="t2")
    retained = state.available_cloud_catalog()
    assert retained is not None
    assert retained.is_partial is True
    assert [e.name for e in retained.entries] == ["live"]
    assert state.resource_cache.entry_count == 1

    # Superseded list result when auth flips mid-flight is discarded.
    mode["behavior"] = "flip-auth-mid-list"
    await state.refresh_cloud_catalog(turn_id="t3")
    assert state.available_cloud_catalog() is None

    # Refresh under new auth generation succeeds and read detects mid-flight auth change.
    mode["behavior"] = "complete"
    await state.refresh_cloud_catalog(turn_id="t4")
    assert state.available_cloud_catalog() is not None
    mode["behavior"] = "flip-auth-mid-read"
    with pytest.raises(SkillProviderError, match="changed during read"):
        await state.read_cloud_skill(
            authority=cloud_auth,
            package="skill://org/live",
            resource="skill://org/live/SKILL.md",
        )

    # Bounded resource cache enforces max_entries and max_bytes.
    cache = CloudResourceCache(max_entries=2, max_bytes=10)
    k1 = (cloud_auth, "skill://a/1", "skill://a/1/SKILL.md")
    k2 = (cloud_auth, "skill://a/2", "skill://a/2/SKILL.md")
    k3 = (cloud_auth, "skill://a/3", "skill://a/3/SKILL.md")
    cache.insert(k1, SkillReadResult(k1[2], "12345"))
    cache.insert(k2, SkillReadResult(k2[2], "123456"))  # 5 + 6 > 10 -> not stored
    assert cache.entry_count == 1
    cache.insert(k2, SkillReadResult(k2[2], "12345"))  # 5 + 5 == 10 -> stored
    assert cache.entry_count == 2
    cache.insert(k3, SkillReadResult(k3[2], "x"))  # exceeds max_entries=2 -> not stored
    assert cache.entry_count == 2
    assert cache.get(k3) is None


# ---------------------------------------------------------------------------
# H-03.4 & H-03.5: V2 merge, plugin denials, skills__installations, cN/eN aliases
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_v2_plugin_denials_counterpart_merge_and_installations_tool(tmp_path: Path):
    cloud_auth = SkillAuthority("cloud", CODEX_APPS_MCP_SERVER_NAME)
    exec_cat = _make_executor_catalog(
        tmp_path,
        skill_name="shared-skill",
        description="Executor copy",
        body="Executor instructions",
        authority_id="exec-auth",
        environment_id="env-1",
        plugin_id="local-plugin-a",
        remote_plugin_id="remote-plugin-a",
    )
    unmatched_exec_cat = _make_executor_catalog(
        tmp_path,
        skill_name="orphan-remote",
        description="Orphan remote executor skill",
        body="Orphan body",
        authority_id="exec-auth-2",
        environment_id="env-1",
        plugin_id="local-plugin-b",
        remote_plugin_id="remote-plugin-missing",
    )
    exec_cat.entries.extend(unmatched_exec_cat.entries)
    exec_cat.roots.update(unmatched_exec_cat.roots)

    cloud_entry = SkillCatalogEntry(
        package="skill://cloud-org/shared-skill",
        authority=cloud_auth,
        name="shared-skill",
        description="Cloud copy",
        main_resource="skill://cloud-org/shared-skill/SKILL.md",
        alias_root="skill://cloud-org",
        remote_plugin_id="remote-plugin-a",
        enabled=True,
    )
    cloud_catalog = SkillCatalog(entries=[cloud_entry])

    class StaticCloudProvider:
        uses_mcp_resources = False

        async def list(self, *, include_cloud_skills: bool = True) -> SkillCatalog:
            return cloud_catalog

        async def read(self, *, authority: SkillAuthority, package: str, resource: str) -> SkillReadResult:
            return SkillReadResult(resource=resource, contents="Cloud instructions")

    cloud_state = CloudSkillState(StaticCloudProvider(), cloud_skill_enabled=True)
    await cloud_state.refresh_cloud_catalog(turn_id="t1")

    selected_plugins = SelectedPluginSnapshot(
        plugins=(
            SelectedPluginInfo(plugin_id="remote-plugin-a", selected_root_id=None),
            SelectedPluginInfo(plugin_id="local-plugin-a", selected_root_id="env-1:local-plugin-a"),
            SelectedPluginInfo(plugin_id="local-plugin-b", selected_root_id="env-1:local-plugin-b"),
        ),
        disabled_plugin_ids=frozenset(),
    )

    unified = UnifiedSkillCatalog(
        cloud_catalog=cloud_catalog,
        executor_catalog=exec_cat,
        cloud_state=cloud_state,
        discovery_v2=True,
        selected_plugins=selected_plugins,
    )

    # Unmatched remote executor skill is disabled because cloud catalog is complete.
    assert [e.name for e in unified.merged.entries] == ["shared-skill"]
    merged_entry = unified.merged.entries[0]
    assert merged_entry.authority.kind == "cloud"
    assert len(merged_entry.sources) == 1
    assert merged_entry.sources[0].authority.kind == "executor"

    # Bind V2 tools -> skills__installations is registered alongside skills__list and skills__read.
    manager = SkillManager(SkillLoader(tmp_path))
    manager.attach_executor_catalog(exec_cat)
    manager.attach_unified_skill_catalog(unified)
    registry = ToolRegistry()
    bind_skill_tools(registry, manager)
    assert registry.get_tool("skills__list") is not None
    assert registry.get_tool("skills__read") is not None
    assert registry.get_tool("skills__installations") is not None
    assert registry.get_tool("skills__read").catalog is exec_cat

    # skills__installations returns both Cloud and Executor locations and sets external_context=True.
    inst_tool = registry.get_tool("skills__installations")
    both = await inst_tool.execute({"package": "shared-skill"})
    assert not both.is_error
    assert both.external_context is True
    both_payload = json.loads(both.content)
    assert len(both_payload["installations"]) == 2
    assert any("package" in loc for loc in both_payload["installations"])
    assert any(loc.get("environment_id") == "env-1" for loc in both_payload["installations"])

    # Filtering skills__installations to executor-only sets external_context=False.
    exec_only = await inst_tool.execute(
        {"package": "shared-skill", "source": {"kind": "executor", "environment_id": "env-1"}}
    )
    assert not exec_only.is_error
    assert exec_only.external_context is False
    exec_payload = json.loads(exec_only.content)
    assert len(exec_payload["installations"]) == 1
    assert exec_payload["installations"][0]["environment_id"] == "env-1"

    # V2 skills__read with source={"kind": "executor", ...} reads executor contents,
    # and because merged installations include Cloud, response carries external_context=True.
    read_tool = registry.get_tool("skills__read")
    read_exec_source = await read_tool.execute(
        {"package": "shared-skill", "source": {"kind": "executor", "environment_id": "env-1"}}
    )
    assert not read_exec_source.is_error
    read_exec_payload = json.loads(read_exec_source.content)
    assert "Executor instructions" in read_exec_payload["contents"]
    assert "installations" in read_exec_payload
    assert read_exec_source.external_context is True

    # Disabled plugin removes both Cloud and executor counterpart via apply_plugin_denials.
    denied_snapshot = SelectedPluginSnapshot(
        plugins=selected_plugins.plugins,
        disabled_plugin_ids=frozenset({"remote-plugin-a"}),
    )
    denied_unified = UnifiedSkillCatalog(
        cloud_catalog=cloud_catalog,
        executor_catalog=exec_cat,
        cloud_state=cloud_state,
        discovery_v2=True,
        selected_plugins=denied_snapshot,
    )
    assert denied_unified.merged.entries == []


@pytest.mark.asyncio
async def test_source_scoped_aliases_hidden_reads_name_disambiguation_and_prompt_rendering(tmp_path: Path):
    visible_cloud = _make_cloud_skill(slug="shared-name", name="shared-name", description="Cloud version")
    hidden_cloud = _make_cloud_skill(
        slug="hidden-ops",
        name="hidden-ops",
        description="Hidden skill",
        prompt_visible=False,
    )
    provider = FrozenCloudSkillProvider.from_json(
        json.dumps(_snapshot_payload([visible_cloud, hidden_cloud]))
    )
    cloud_state = CloudSkillState(provider, cloud_skill_enabled=True)
    await cloud_state.refresh_cloud_catalog(turn_id="t1")

    exec_cat = _make_executor_catalog(
        tmp_path,
        skill_name="shared-name",
        description="Executor version",
        body="Executor body",
    )

    unified = UnifiedSkillCatalog(
        cloud_catalog=cloud_state.available_cloud_catalog(),
        executor_catalog=exec_cat,
        cloud_state=cloud_state,
        discovery_v2=False,
    )

    # c0 maps to cloud alias_root; e0 maps to executor alias_root.
    assert unified.aliases.mapping_for("cloud") == {"c0": "skill://cloud-org"}
    assert "e0" in unified.aliases.mapping_for("executor")

    # Cross-authority alias resolution is blocked (e0/shared-name cannot match cloud, c0/shared-name cannot match executor).
    read_tool = ReadSkillTool(unified)
    cloud_by_alias = await read_tool.execute({"package": "c0/shared-name"})
    assert not cloud_by_alias.is_error
    assert cloud_by_alias.external_context is True
    cloud_payload = json.loads(cloud_by_alias.content)
    assert "Cloud instructions" in cloud_payload["contents"]
    assert "skill_root" not in cloud_payload

    exec_by_alias = await read_tool.execute({"package": "e0/shared-name"})
    assert not exec_by_alias.is_error
    assert exec_by_alias.external_context is False
    exec_payload = json.loads(exec_by_alias.content)
    assert "Executor body" in exec_payload["contents"]
    assert "skill_root" in exec_payload

    # Leading-zero alias rejected.
    bad_alias = await read_tool.execute({"package": "c00/shared-name"})
    assert bad_alias.is_error
    assert bad_alias.external_context is False

    # Ambiguous bare name across Cloud + Executor errors cleanly.
    ambiguous = await read_tool.execute({"package": "shared-name"})
    assert ambiguous.is_error
    assert "ambiguous" in ambiguous.content

    # Hidden skill is omitted from skills__list and prompt catalog, but explicitly readable by package.
    list_tool = ListSkillsTool(unified)
    cloud_list = await list_tool.execute({"authority": {"kind": "cloud"}})
    assert not cloud_list.is_error
    assert cloud_list.external_context is True
    listed_names = [item["name"] for item in json.loads(cloud_list.content)["skills"]]
    assert listed_names == ["shared-name"]

    exec_list = await list_tool.execute({"authority": {"kind": "executor"}})
    assert not exec_list.is_error
    assert exec_list.external_context is False

    hidden_read = await read_tool.execute({"package": "skill://cloud-org/hidden-ops"})
    assert not hidden_read.is_error
    assert hidden_read.external_context is True
    assert "hidden-ops" in json.loads(hidden_read.content)["contents"]

    # Prompt rendering includes both cloud package and executor package, omits hidden-ops.
    manager = SkillManager(SkillLoader(tmp_path))
    manager.attach_executor_catalog(exec_cat)
    manager.attach_unified_skill_catalog(unified)
    rendered = SkillExecutor(manager).build_layer1_summary()
    assert "cloud package:" in rendered
    assert "executor package:" in rendered
    assert "hidden-ops" not in rendered


# ---------------------------------------------------------------------------
# H-03.6: Authority-sensitive memory pollution & transcript projection
# ---------------------------------------------------------------------------


def test_authority_sensitive_memory_pollution_and_projection():
    cloud_record = project_tool_call(
        {
            "id": "tc-cloud",
            "name": "skills__read",
            "status": "success",
            "args": {"package": "c0/alpha"},
            "external_context": True,
        }
    )
    exec_record = project_tool_call(
        {
            "id": "tc-exec",
            "name": "skills__read",
            "status": "success",
            "args": {"package": "e0/local"},
            "external_context": False,
        }
    )
    failed_cloud_record = project_tool_call(
        {
            "id": "tc-cloud-err",
            "name": "skills__read",
            "status": "failed",
            "args": {"package": "c0/missing"},
            "external_context": True,
        }
    )

    assert cloud_record["externalContext"] is True
    assert exec_record["externalContext"] is False

    assert pollution_sources_from_tool_calls([exec_record]) == []
    assert pollution_sources_from_tool_calls([failed_cloud_record]) == []
    assert pollution_sources_from_tool_calls([cloud_record]) == ["skills__read"]

    memory_settings = SimpleNamespace(disable_on_external_context=True, generate_memories=True)
    exec_transcript = [{"role": "assistant", "tool_calls": [exec_record]}]
    cloud_transcript = [{"role": "assistant", "tool_calls": [exec_record, cloud_record]}]

    assert pollution_sources_from_transcript(exec_transcript) == []
    assert fork_memory_state("enabled", exec_transcript, memory_settings=memory_settings) == (
        "enabled",
        False,
        [],
    )
    assert fork_memory_state("enabled", cloud_transcript, memory_settings=memory_settings) == (
        "polluted",
        True,
        ["skills__read"],
    )


# ---------------------------------------------------------------------------
# H-03.7: AppServerService eager snapshot load & thread CloudSkillState
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_app_server_service_loads_frozen_cloud_snapshot_and_gates_local_env(tmp_path: Path):
    from backend.app_server.service import AppServerService

    snapshot_file = tmp_path / "frozen.json"
    snapshot_file.write_text(json.dumps(_snapshot_payload([_make_cloud_skill(slug="ops", name="ops")])), encoding="utf-8")

    service = AppServerService(
        default_workspace=tmp_path,
        cloud_skills_snapshot=snapshot_file,
    )
    assert service.cloud_skill_provider is not None

    # Deleting the file after AppServerService init still works.
    snapshot_file.unlink()

    state, aliases = service.get_or_create_thread_cloud_skill_state(
        "thread-cloud",
        cloud_skill_enabled=True,
        has_local_environment=False,
    )
    assert state is not None and aliases is not None
    await state.refresh_cloud_catalog(turn_id="turn-1")
    catalog = state.available_cloud_catalog()
    assert catalog is not None
    assert [e.name for e in catalog.entries] == ["ops"]

    local_state, _ = service.get_or_create_thread_cloud_skill_state(
        "thread-local",
        cloud_skill_enabled=True,
        has_local_environment=True,
    )
    assert local_state is not None
    assert local_state.cloud_skills_available is False
    assert local_state.cloud_skill_enabled is False

    await service.shutdown()

    bad_file = tmp_path / "bad.json"
    bad_file.write_text('{"unexpected": true}', encoding="utf-8")
    with pytest.raises(SkillProviderError):
        AppServerService(default_workspace=tmp_path, cloud_skills_snapshot=bad_file)
