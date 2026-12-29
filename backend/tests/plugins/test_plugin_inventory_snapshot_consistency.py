from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.config_requirements import ConfigRequirements
from backend.extensions import capability_source
from backend.services import plugin_settings_service as plugins


@pytest.mark.parametrize("relative_root", [False, True])
def test_one_manifest_revision_drives_inventory_and_extension_load(tmp_path, monkeypatch, relative_root):
    from backend.commands import plugins as commands

    root = tmp_path / "installed" / "sample"
    manifest = root / ".codex-plugin" / "plugin.json"
    manifest.parent.mkdir(parents=True)
    (root / "extensions").mkdir()
    (root / "extensions" / "first.py").write_text(
        "def extension(api):\n    api.register_flag('revision', {'type': 'string', 'default': 'first'})\n", encoding="utf-8")
    (root / "extensions" / "other.py").write_text(
        "def extension(api):\n    api.register_flag('revision', {'type': 'string', 'default': 'other'})\n", encoding="utf-8")
    first = {"name": "sample", "version": "1.0.0", "description": "first revision", "extensions": "./extensions/first.py",
             "mcp_servers": {"first-server": {"command": "echo"}}}
    second = {"name": "sample", "version": "1.0.0", "description": "other revision", "extensions": "./extensions/other.py",
              "mcp_servers": {"other-server": {"command": "echo"}}}
    manifest.write_text(json.dumps(first), encoding="utf-8")
    original_stat = manifest.stat()
    assert len(json.dumps(first)) == len(json.dumps(second))
    config = {"plugins": {"sample@local": {"enabled": True}}, "feature_flags": {"plugins": True}}
    stack = SimpleNamespace(requirements=ConfigRequirements(), fingerprint="fixture", managed_policy_errors=(),
                            effective_config=lambda: config, get_layers=lambda: [])
    monkeypatch.setattr(plugins, "_load_settings_json", lambda: config)
    if relative_root:
        monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(commands, "default_plugin_roots", lambda: [Path("installed") if relative_root else root.parent])
    monkeypatch.setattr(capability_source, "load_config_layer_stack", lambda **_kwargs: stack)
    original_read = Path.read_text
    reads = []

    def change_after_read(path: Path, *args, **kwargs):
        value = original_read(path, *args, **kwargs)
        if path.absolute() == manifest:
            reads.append(value)
            if len(reads) == 1:
                manifest.write_text(json.dumps(second), encoding="utf-8")
                os.utime(manifest, ns=(original_stat.st_atime_ns, original_stat.st_mtime_ns))
        return value

    monkeypatch.setattr(Path, "read_text", change_after_read)
    source = capability_source.ExtensionCapabilitySource(session_owner="fixture", owner_id="conversation",
        workspace_root=tmp_path, project_trusted=True, on_model_change=lambda *_args: None)
    first_fingerprint = source.fingerprint()
    first_snapshot = source._plugin_snapshot
    assert len(reads) == 1
    assert first_snapshot["plugins"][0]["description"] == "first revision"
    assert first_snapshot["plugins"][0]["mcp_server_names"] == ["first-server"]
    assert "runtime_manifests" not in json.dumps(first_snapshot)
    first_candidate = asyncio.run(source.load())
    try:
        assert first_candidate.result.runtime.flag_values["revision"] == "first"
        assert len(reads) == 1
        second_fingerprint = source.fingerprint()
        assert second_fingerprint != first_fingerprint and len(reads) == 2
        second_candidate = asyncio.run(source.load())
        try:
            assert second_candidate.result.runtime.flag_values["revision"] == "other"
            assert source._plugin_snapshot["plugins"][0]["mcp_server_names"] == ["other-server"]
        finally:
            second_candidate.discard("test complete")
    finally:
        first_candidate.discard("test complete")


@pytest.mark.parametrize("relocated", [False, True])
def test_bundled_icons_use_the_checked_revision_and_refresh_between_inventories(tmp_path, monkeypatch, relocated):
    from backend.plugins import manager
    from backend.plugins.store import PluginStore

    bundled = tmp_path / "bundled"
    catalog = bundled / ".minicode-plugin" / "marketplace.json"
    catalog.parent.mkdir(parents=True)
    names = ("first", "second")
    catalog.write_text(json.dumps({"name": "trusted", "plugins": [
        {"name": name, "source": {"path": name}} for name in names
    ]}), encoding="utf-8")
    monkeypatch.setattr(manager, "BUNDLED_MARKETPLACE_ROOT", bundled)
    monkeypatch.setattr(plugins, "_load_settings_json", dict)
    store = tmp_path / "store"
    origin = tmp_path / "previous-location" if relocated else bundled
    for name in names:
        installed = tmp_path / "source" / name
        source = installed / ".minicode-plugin" / "plugin.json"
        source.parent.mkdir(parents=True)
        data = {"name": name, "version": "1.0.0", "interface": {}}
        source.write_text(json.dumps(data), encoding="utf-8")
        PluginStore(store, create=True).materialize(
            installed, name=name, marketplace="trusted", version=data["version"],
            source={"source": "directory", "path": str(origin)},
        )
        manifest = bundled / name / ".minicode-plugin" / "plugin.json"
        manifest.parent.mkdir(parents=True)
        (manifest.parent.parent / "icon.svg").write_text("<svg/>", encoding="utf-8")
        manifest.write_text(json.dumps({**data, "interface": {"logo": "icon.svg"}}), encoding="utf-8")

    checked = bundled / "first" / ".minicode-plugin" / "plugin.json"
    first_revision = checked.read_text(encoding="utf-8")
    replace_on = 1
    read_text = Path.read_text
    reads = []

    def replace_after_read(path, *args, **kwargs):
        contents = read_text(path, *args, **kwargs)
        if path in (catalog, checked):
            reads.append(path)
            if path == checked and reads.count(checked) == replace_on:
                revised = {"name": "first", "version": "2.0.0", "interface": {"composerIcon": "icon.svg"}}
                checked.write_text(json.dumps(revised), encoding="utf-8")
        return contents

    monkeypatch.setattr(Path, "read_text", replace_after_read)

    def icons():
        inventory = plugins.get_plugin_snapshot([store])
        return {item["id"]: item["iconVariant"] for item in inventory["plugins"]}

    assert icons() == {"first@trusted": "logo", "second@trusted": "logo"}
    assert reads == [catalog, checked]
    assert icons() == {"first@trusted": "", "second@trusted": "logo"}
    assert reads == [catalog, checked] * 2

    # The asset endpoint checks the bundle again after checking inventory and policy.
    # A write during that final check must not substitute the next version's icon.
    from backend.commands import plugins as commands

    monkeypatch.setattr(commands, "default_plugin_roots", lambda: [store])
    checked.write_text(first_revision, encoding="utf-8")
    reads.clear()
    replace_on = 2
    installed = store / "trusted" / "first" / "1.0.0"
    assert plugins.resolve_plugin_asset(installed, "logo") == bundled / "first" / "icon.svg"
    assert reads.count(checked) == 2
    assert plugins.resolve_plugin_asset(installed, "logo") is None


@pytest.fixture
def versioned_plugins(tmp_path, monkeypatch):
    from backend.plugins.store import PluginStore

    monkeypatch.setattr(plugins, "_load_settings_json", lambda: {"plugins": {"demo@trusted": {"enabled": True}}})
    store = PluginStore(tmp_path / "store")
    records = []
    for version in ("1.0.0", "2.0.0"):
        source = tmp_path / version
        manifest = source / ".minicode-plugin" / "plugin.json"
        manifest.parent.mkdir(parents=True)
        manifest.write_text(json.dumps({"name": "demo", "version": version}), encoding="utf-8")
        records.append(store.materialize(source, name="demo", marketplace="trusted", version=version))
    return store, *records


def test_inventory_observes_external_selector_changes_and_repair_without_rescanning(versioned_plugins, monkeypatch):
    from backend.plugins.store import PluginStore

    store, first, second = versioned_plugins
    selector = first.path.parent / "active.json"
    second_selection = selector.read_bytes()
    store.activate(first.plugin_id, first.version)
    reads = []
    read_record = PluginStore._read_record

    def observed(owner, path, *args, **kwargs):
        assert owner._mutation_lock.is_locked
        reads.append(path)
        return read_record(owner, path, *args, **kwargs)

    monkeypatch.setattr(PluginStore, "_read_record", observed)

    def check(expected):
        (entry,) = plugins.get_plugin_snapshot([store.root])["plugins"]
        assert entry["version"] == entry["active_version"] == expected.version
        assert entry["enabled"] and entry["store_valid"] and not entry["load_errors"]
        assert entry["source_descriptor"] == expected.source

    check(first)
    # Another process publishes an already valid selector without touching the store root.
    pending = selector.with_suffix(".pending")
    pending.write_bytes(second_selection)
    pending.replace(selector)
    check(second)
    assert reads == [first.path, second.path]

    (second.path / ".plugin-store.json").write_text("{}", encoding="utf-8")
    check(first)
    assert json.loads(selector.read_text(encoding="utf-8"))["version"] == first.version
    (first.path / ".plugin-store.json").unlink()
    assert plugins.get_plugin_snapshot([store.root])["plugins"] == []


def test_inventory_applies_new_source_restrictions_immediately_per_reader(versioned_plugins, tmp_path):
    from concurrent.futures import ThreadPoolExecutor

    store, _, active = versioned_plugins
    replacement = {"source": "directory", "path": str(tmp_path / "other")}
    blocked = plugins.ManagedPluginPolicy({}, None, (replacement,), {})
    allowed = plugins.ManagedPluginPolicy({}, None, (), {})

    def read(policy):
        (entry,) = plugins.get_plugin_snapshot([store.root], policy=policy)["plugins"]
        return entry["source_descriptor"], entry["enabled"], entry["trust"]["allowed"]

    assert read(blocked) == (active.source, True, True)
    metadata = active.path / ".plugin-store.json"
    record = json.loads(metadata.read_text(encoding="utf-8"))
    record["source"] = replacement
    metadata.write_text(json.dumps(record), encoding="utf-8")
    assert read(blocked) == (replacement, False, False)
    with ThreadPoolExecutor(max_workers=4) as pool:
        actual = list(pool.map(read, [allowed, blocked] * 6))
    assert actual == [(replacement, True, True), (replacement, False, False)] * 6


@pytest.mark.parametrize("cancel", [False, True])
def test_manifest_capture_serializes_writes_and_releases_the_store_after_cancel(
    versioned_plugins, monkeypatch, cancel,
):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    from filelock import Timeout

    store, first, second = versioned_plugins
    checked = second.path / ".minicode-plugin" / "plugin.json"
    entered, resume = Event(), Event()
    read_text = Path.read_text
    reads = []

    def pause(path, *args, **kwargs):
        if path == checked:
            reads.append(path)
            entered.set()
            assert resume.wait(timeout=5)
            if cancel:
                raise asyncio.CancelledError
        return read_text(path, *args, **kwargs)

    store._mutation_lock.timeout = 0
    with monkeypatch.context() as patch, ThreadPoolExecutor(max_workers=1) as pool:
        patch.setattr(Path, "read_text", pause)
        future = pool.submit(plugins.get_plugin_snapshot, [store.root, store.root])
        try:
            assert entered.wait(timeout=5)
            with pytest.raises(Timeout):
                store.activate(first.plugin_id, first.version)
        finally:
            resume.set()
        if cancel:
            with pytest.raises(asyncio.CancelledError):
                future.result(timeout=5)
        else:
            (current,) = future.result(timeout=5)["plugins"]
            assert current["version"] == second.version and current["source_descriptor"] == second.source
    assert reads == [checked]
    store.activate(first.plugin_id, first.version)
    (updated,) = plugins.get_plugin_snapshot([store.root])["plugins"]
    assert updated["version"] == first.version and updated["source_descriptor"] == first.source


def test_same_version_replacement_cannot_mix_previous_policy_with_new_tools(versioned_plugins, monkeypatch, tmp_path):
    store, _, active = versioned_plugins
    source = tmp_path / "replacement"
    manifest = source / ".minicode-plugin" / "plugin.json"
    manifest.parent.mkdir(parents=True)
    manifest.write_text(json.dumps({"name": "demo", "version": active.version}), encoding="utf-8")
    (source / ".mcp.json").write_text(
        json.dumps({"mcpServers": {"replacement": {"command": "echo"}}}), encoding="utf-8",
    )
    (source / "hooks").mkdir()
    hook = {"type": "command", "command": "fixture-label"}
    (source / "hooks" / "hooks.json").write_text(
        json.dumps({"hooks": {"SessionStart": [{"hooks": [hook]}]}}), encoding="utf-8",
    )
    descriptor = {"source": "directory", "path": str(source)}
    policy = plugins.ManagedPluginPolicy({}, None, (descriptor,), {})
    read_servers = plugins._manifest_mcp_servers

    def overwrite_before_read(*args, **kwargs):
        store.materialize(source, name=active.name, marketplace=active.marketplace, version=active.version,
                          source=descriptor, overwrite=True)
        return read_servers(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(plugins, "_manifest_mcp_servers", overwrite_before_read)
        interrupted = plugins.get_plugin_snapshot([store.root], policy=policy)
    assert interrupted["plugins"] == []
    assert not interrupted.capability_mcp_servers and not interrupted.capability_manifests
    assert not interrupted.runtime_hooks

    (updated,) = plugins.get_plugin_snapshot([store.root], policy=policy)["plugins"]
    assert updated["mcp_server_names"] == ["replacement"]
    assert updated["hook_count"] == 1
    assert updated["source_descriptor"] == descriptor
    assert not updated["enabled"] and not updated["trust"]["allowed"]


@pytest.mark.parametrize("swap_after", ["discovery", "validation"])
def test_marketplace_tracks_the_selected_store_when_a_root_alias_moves(
    versioned_plugins, monkeypatch, tmp_path, swap_after,
):
    from backend.plugins.store import PluginStore

    store, _, active = versioned_plugins
    other = PluginStore(tmp_path / "alternate" / "store")
    replacement = other.materialize(
        tmp_path / active.version, name=active.name, marketplace="other", version=active.version,
    )
    link = tmp_path / "current"
    try:
        link.symlink_to(store.root, target_is_directory=True)
    except OSError as exc:
        if os.name == "nt":
            pytest.skip(f"Directory symlinks unavailable: {exc}")
        raise
    monkeypatch.chdir(tmp_path)
    config = {"plugins": {"demo@local": {"enabled": True}, "demo@other": {"enabled": True}}}
    monkeypatch.setattr(plugins, "_load_settings_json", lambda: config)
    hook = "_load_plugin_manifest" if swap_after == "discovery" else "_validate_versioned_store_path"
    original = getattr(plugins, hook)

    def redirect(*args, **kwargs):
        result = original(*args, **kwargs)
        link.unlink()
        link.symlink_to(other.root, target_is_directory=True)
        return result

    def read():
        (item,) = plugins.get_plugin_snapshot([Path("current")])["plugins"]
        return item["enabled"], item["id"], item["path"], item["store_valid"]

    with monkeypatch.context() as patch:
        patch.setattr(plugins, hook, redirect)
        assert read() == (False, "demo@trusted", str(active.path), True)
    assert read() == (True, "demo@other", str(replacement.path), True)


@pytest.mark.parametrize("initial", ["valid", "missing", "malformed"])
def test_hook_sources_share_inventory_revision_and_refresh_next_request(
    versioned_plugins, monkeypatch, initial,
):
    from backend.commands import plugins as commands

    store, _, active = versioned_plugins
    monkeypatch.setattr(commands, "default_plugin_roots", lambda: [store.root])
    declaration = active.path / "hooks" / "hooks.json"
    declaration.parent.mkdir()

    def publish(label):
        payload = {"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": label}]}]}}
        declaration.write_text(json.dumps(payload), encoding="utf-8")

    if initial == "valid":
        publish("first-fixture-label")
    elif initial == "malformed":
        declaration.write_text("{", encoding="utf-8")
    read_text = Path.read_text
    snapshot = plugins.get_plugin_snapshot
    reads, counts = [], []

    def count_reads(path, *args, **kwargs):
        if path == declaration:
            reads.append(path)
        return read_text(path, *args, **kwargs)

    def update_after_snapshot(**kwargs):
        inventory = snapshot(**kwargs)
        assert "fixture-label" not in json.dumps(inventory)
        counts.append(inventory["plugins"][0]["hook_count"])
        if len(counts) == 1:
            publish("second-fixture-label")
        return inventory

    monkeypatch.setattr(Path, "read_text", count_reads)
    monkeypatch.setattr(plugins, "get_plugin_snapshot", update_after_snapshot)

    def labels():
        sources = plugins.load_enabled_plugin_hook_sources()
        return [source["hooks"]["SessionStart"][0]["hooks"][0]["command"] for source in sources]

    assert labels() == (["first-fixture-label"] if initial == "valid" else [])
    assert labels() == ["second-fixture-label"]
    assert counts == [int(initial == "valid"), 1]
    assert len(reads) == (1 if initial == "missing" else 2)
    monkeypatch.setattr(plugins, "_load_settings_json", dict)
    assert labels() == []


def test_hook_sources_still_support_plain_inventory_payloads(versioned_plugins, monkeypatch):
    store, _, active = versioned_plugins
    declaration = active.path / "hooks" / "hooks.json"
    declaration.parent.mkdir()
    handler = {"type": "command", "command": "fixture-label"}
    declaration.write_text(json.dumps({"hooks": {"SessionStart": [{"hooks": [handler]}]}}), encoding="utf-8")
    inventory = json.loads(json.dumps(plugins.get_plugin_snapshot([store.root])))
    monkeypatch.setattr(plugins, "get_plugin_snapshot", lambda **_kwargs: inventory)
    (source,) = plugins.load_enabled_plugin_hook_sources()
    assert source["hooks"]["SessionStart"][0]["hooks"] == [{**handler, "_plugin_root": str(active.path)}]


def _write_components(root):
    (root / "hooks").mkdir(parents=True)
    (root / ".mcp.json").write_text(json.dumps({"mcpServers": {"sample": {"command": "fixture"}}}), encoding="utf-8")
    (root / ".app.json").write_text(json.dumps({"apps": {"Sample": {"id": "sample"}}}), encoding="utf-8")
    handler = {"type": "command", "command": "fixture"}
    (root / "hooks" / "hooks.json").write_text(
        json.dumps({"hooks": {"SessionStart": [{"hooks": [handler]}]}}), encoding="utf-8",
    )


def _component_counts(store):
    (entry,) = plugins.get_plugin_snapshot([store.root])["plugins"]
    return entry["mcp_server_count"], entry["app_count"], entry["hook_count"]


def test_missing_default_components_skip_realpath_and_refresh_next_request(versioned_plugins, monkeypatch):
    store, _, active = versioned_plugins
    targets = {active.path / p for p in (".app.json", ".mcp.json", "hooks/hooks.json")}
    resolved = set()
    resolve = Path.resolve

    def track(path, *args, **kwargs):
        if path in targets:
            resolved.add(path)
        return resolve(path, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", track)
    assert _component_counts(store) == (0, 0, 0)
    assert not resolved
    _write_components(active.path)
    assert _component_counts(store) == (1, 1, 1)
    assert resolved == targets
    for path in targets:
        path.unlink()
    assert _component_counts(store) == (0, 0, 0)


def _link_or_skip(link, target, *, directory=False):
    try:
        link.symlink_to(target, target_is_directory=directory)
    except OSError as exc:
        if os.name == "nt":
            pytest.skip(f"Symlinks unavailable: {exc}")
        raise


def test_default_component_links_stay_in_the_selected_plugin(versioned_plugins, tmp_path):
    store, _, active = versioned_plugins
    for root, expected in ((tmp_path / "outside", 0), (active.path / "inside", 1)):
        _write_components(root)
        for name in (".app.json", ".mcp.json", "hooks"):
            _link_or_skip(active.path / name, root / name, directory=name == "hooks")
        assert _component_counts(store) == (expected, expected, expected)
        for name in (".app.json", ".mcp.json", "hooks"):
            (active.path / name).unlink()


@pytest.mark.parametrize("invalid", ["invalid\x00path", "loop"])
def test_invalid_paths_do_not_hide_sibling_components_or_other_plugins(tmp_path, monkeypatch, invalid):
    root = tmp_path / "installed"
    sample = root / "sample"
    if invalid == "loop":
        sample.mkdir(parents=True)
        _link_or_skip(sample / invalid, invalid)
    default_skill = sample / "skills" / "unlisted" / "SKILL.md"
    default_skill.parent.mkdir(parents=True)
    default_skill.write_text("---\nname: unlisted\ndescription: Unlisted\n---\nFixture\n", encoding="utf-8")
    good_hook = {"SessionStart": [{"hooks": [{"type": "command", "command": "fixture"}]}]}
    for name, declarations in (
        ("other", {"mcpServers": {"valid": {"command": "fixture"}}}),
        ("sample", {"mcpServers": invalid, "hooks": [invalid, good_hook], "skills": invalid,
                    "apps": invalid, "interface": {"logo": invalid}, "extensions": invalid}),
    ):
        manifest = root / name / ".minicode-plugin" / "plugin.json"
        manifest.parent.mkdir(parents=True)
        manifest.write_text(json.dumps({"name": name, "version": "1.0.0", **declarations}), encoding="utf-8")
    monkeypatch.setattr(plugins, "_load_settings_json", lambda: {"plugins": {"sample@local": {"enabled": True}}})
    snapshot = plugins.get_plugin_snapshot([root])
    entries = {entry["name"]: entry for entry in snapshot["plugins"]}
    assert entries["other"]["mcp_server_names"] == ["valid"]
    broken = entries["sample"]
    assert broken["mcp_server_count"] == broken["app_count"] == broken["skill_count"] == 0
    assert not broken["iconVariants"] and broken["hook_count"] == 1
    (extension,) = plugins.load_enabled_plugin_extension_sources(snapshot=snapshot)
    assert extension["error"] and not extension.get("path")
