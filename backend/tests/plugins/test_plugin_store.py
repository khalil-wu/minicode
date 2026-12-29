from __future__ import annotations

import json
from pathlib import Path

import pytest

from backend.plugins.store import (
    ACTIVE_SELECTOR_SCHEMA_VERSION,
    STORE_METADATA_SCHEMA_VERSION,
    PluginStore,
    PluginStoreRecordError,
)


def _plugin_source(tmp_path: Path, name: str = "demo") -> Path:
    source = tmp_path / "source"
    manifest_dir = source / ".minicode-plugin"
    manifest_dir.mkdir(parents=True)
    (manifest_dir / "plugin.json").write_text(
        json.dumps({"name": name}),
        encoding="utf-8",
    )
    return source


def _source_descriptor(source: Path) -> dict[str, str]:
    return {"source": "directory", "path": str(source.resolve())}


def _metadata(path: Path) -> dict[str, object]:
    return json.loads((path / ".plugin-store.json").read_text(encoding="utf-8"))


def test_materialize_writes_path_derived_schema_and_selector(tmp_path: Path) -> None:
    source = _plugin_source(tmp_path)
    store = PluginStore(tmp_path / "store", create=True)

    record = store.materialize(
        source,
        name="demo",
        marketplace="trusted",
        version="1.2.3",
        source=_source_descriptor(source),
    )

    metadata = _metadata(record.path)
    selector = json.loads(
        (record.path.parent / "active.json").read_text(encoding="utf-8")
    )
    assert record.plugin_id == "demo@trusted"
    assert record.version == "1.2.3"
    assert metadata["schema_version"] == STORE_METADATA_SCHEMA_VERSION
    assert metadata["id"] == "demo@trusted"
    assert metadata["name"] == "demo"
    assert metadata["marketplace"] == "trusted"
    assert metadata["version"] == "1.2.3"
    assert Path(str(metadata["path"])).absolute() == record.path.absolute()
    assert selector == {
        "schema_version": ACTIVE_SELECTOR_SCHEMA_VERSION,
        "id": "demo@trusted",
        "version": "1.2.3",
        "path": str(record.path.absolute()),
    }
    assert store.active("demo@trusted") == record
    assert store.reconcile() == {
        "ok": True,
        "plugins": 1,
        "errors": [],
        "repaired": [],
    }


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("id", "forged@trusted"),
        ("name", "forged"),
        ("marketplace", "forged"),
        ("version", "9.9.9"),
        ("path", "/outside/store/demo/1.0.0"),
    ],
)
def test_metadata_mismatch_is_not_runtime_loadable(
    tmp_path: Path,
    field: str,
    value: str,
) -> None:
    source = _plugin_source(tmp_path)
    store = PluginStore(tmp_path / "store", create=True)
    record = store.materialize(
        source,
        name="demo",
        marketplace="trusted",
        version="1.0.0",
        source=_source_descriptor(source),
    )
    metadata_path = record.path / ".plugin-store.json"
    metadata = _metadata(record.path)
    metadata[field] = value
    metadata_path.write_text(json.dumps(metadata), encoding="utf-8")

    assert store.list() == []
    assert store.list(active_only=True) == []
    assert store.active("demo@trusted") is None
    report = store.reconcile()
    assert report["ok"] is False
    assert any(field in str(error) or "physical path" in str(error) for error in report["errors"])
    with pytest.raises(PluginStoreRecordError):
        store.materialize(
            source,
            name="demo",
            marketplace="trusted",
            version="1.0.0",
            source=_source_descriptor(source),
        )


@pytest.mark.parametrize(
    "descriptor",
    [
        {},
        {"source": "unknown", "path": "/tmp/source"},
        {"source": "directory", "path": "relative/source"},
        {"source": "npm", "package": 42},
        {"source": "github", "repo": "owner"},
        {"source": "directory", "path": "/tmp/source", "marketplace": "other"},
    ],
)
def test_source_descriptor_schema_is_validated(
    tmp_path: Path,
    descriptor: dict[str, object],
) -> None:
    source = _plugin_source(tmp_path)
    store = PluginStore(tmp_path / "store")

    with pytest.raises(PluginStoreRecordError):
        store.materialize(
            source,
            name="demo",
            marketplace="trusted",
            version="local",
            source=descriptor,
        )


@pytest.mark.parametrize(
    "segment",
    [
        "../escape",
        r"..\escape",
        ".",
        "",
        "CON",
        "foo:bar",
        "foo/bar",
    ],
)
def test_store_path_segments_reject_traversal_and_windows_aliases(
    tmp_path: Path,
    segment: str,
) -> None:
    store = PluginStore(tmp_path / "store")
    with pytest.raises(ValueError):
        store.version_path(segment, "demo", "local")
    with pytest.raises(ValueError):
        store.version_path("trusted", segment, "local")
    if segment:
        with pytest.raises(ValueError):
            store.version_path("trusted", "demo", segment)


def test_stale_selector_recovers_to_highest_valid_semver(tmp_path: Path) -> None:
    source = _plugin_source(tmp_path)
    store = PluginStore(tmp_path / "store", create=True)
    descriptor = _source_descriptor(source)
    store.materialize(
        source,
        name="demo",
        marketplace="trusted",
        version="1.9.9",
        source=descriptor,
    )
    store.materialize(
        source,
        name="demo",
        marketplace="trusted",
        version="2.0.0-beta.1",
        source=descriptor,
        activate=False,
    )

    selector_path = tmp_path / "store" / "trusted" / "demo" / "active.json"
    selector_path.write_text(
        json.dumps(
            {
                "schema_version": ACTIVE_SELECTOR_SCHEMA_VERSION,
                "id": "demo@trusted",
                "version": "99.0.0",
                "path": str(selector_path.parent / "99.0.0"),
            }
        ),
        encoding="utf-8",
    )

    active = store.active("demo@trusted")
    assert active is not None
    assert active.version == "2.0.0-beta.1"
    repaired = json.loads(selector_path.read_text(encoding="utf-8"))
    assert repaired["version"] == "2.0.0-beta.1"
    assert repaired["id"] == "demo@trusted"
    assert store.reconcile()["ok"] is True


def test_stale_selector_prefers_local_version(tmp_path: Path) -> None:
    source = _plugin_source(tmp_path)
    store = PluginStore(tmp_path / "store", create=True)
    descriptor = _source_descriptor(source)
    store.materialize(
        source,
        name="demo",
        marketplace="trusted",
        version="9.9.9",
        source=descriptor,
    )
    store.materialize(
        source,
        name="demo",
        marketplace="trusted",
        version="local",
        source=descriptor,
        activate=False,
    )
    selector_path = tmp_path / "store" / "trusted" / "demo" / "active.json"
    selector_path.write_text("{}", encoding="utf-8")

    active = store.active("demo@trusted")
    assert active is not None
    assert active.version == "local"


def test_stale_selector_without_valid_versions_is_reported(tmp_path: Path) -> None:
    source = _plugin_source(tmp_path)
    store = PluginStore(tmp_path / "store", create=True)
    record = store.materialize(
        source,
        name="demo",
        marketplace="trusted",
        version="1.0.0",
        source=_source_descriptor(source),
    )
    (record.path / ".plugin-store.json").unlink()

    assert store.active("demo@trusted") is None
    report = store.reconcile()
    assert report["ok"] is False
    assert any("missing" in str(error) or "stale" in str(error) for error in report["errors"])


def test_stage_remove_rejects_constraints_and_supports_rollback(tmp_path: Path) -> None:
    source = _plugin_source(tmp_path)
    store = PluginStore(tmp_path / "store", create=True)
    store.materialize(
        source,
        name="demo",
        marketplace="trusted",
        version="local",
        source=_source_descriptor(source),
    )
    with pytest.raises(ValueError):
        store.stage_remove("demo@trusted@^1")

    removal = store.stage_remove("demo@trusted")
    assert removal is not None
    assert not removal.original.exists()
    assert removal.staged.exists()
    store.rollback_remove(removal)
    assert removal.original.exists()
    store.commit_remove(None)


def test_symlinked_store_version_is_fail_closed(tmp_path: Path) -> None:
    source = _plugin_source(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / ".minicode-plugin").mkdir()
    (outside / ".minicode-plugin" / "plugin.json").write_text(
        '{"name":"demo"}',
        encoding="utf-8",
    )
    store = PluginStore(tmp_path / "store", create=True)
    base = tmp_path / "store" / "trusted" / "demo"
    base.mkdir(parents=True)
    version = base / "local"
    try:
        version.symlink_to(outside, target_is_directory=True)
    except OSError:
        pytest.skip("symlinks are unavailable in this environment")
    assert store.list() == []
    assert store.list(active_only=True) == []
    report = store.reconcile()
    assert report["ok"] is False
    assert any("symlink" in str(error) for error in report["errors"])


def test_runtime_discovery_reads_the_selected_record_once_and_repairs_damage(tmp_path, monkeypatch):
    from backend.commands.plugins import _active_versioned_manifests

    store = PluginStore(tmp_path / "store")
    source = _plugin_source(tmp_path)
    first, second = [
        store.materialize(source, name="demo", marketplace="trusted", version=version,
                          source=_source_descriptor(source), activate=version == "1.0.0")
        for version in ("1.0.0", "2.0.0")
    ]
    paths = [record.path / ".minicode-plugin" / "plugin.json" for record in (first, second)]
    reads = []
    original = PluginStore._read_record

    def observed(owner, path, *args, **kwargs):
        assert owner._mutation_lock.is_locked
        reads.append(path)
        return original(owner, path, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(PluginStore, "_read_record", observed)
        assert _active_versioned_manifests(store.root) == [paths[0]]
        assert reads == [first.path]

    assert [entry.version for entry in store.list()] == ["1.0.0", "2.0.0"]
    store.activate(first.plugin_id, second.version)
    assert _active_versioned_manifests(store.root) == [paths[1]]
    (second.path / ".plugin-store.json").write_text("{}", encoding="utf-8")
    assert _active_versioned_manifests(store.root) == [paths[0]]
    selector = json.loads((first.path.parent / "active.json").read_text(encoding="utf-8"))
    assert selector["version"] == first.version
    (first.path / ".plugin-store.json").unlink()
    assert _active_versioned_manifests(store.root) == []


def test_active_scan_keeps_the_store_lock_and_follows_completed_switches(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from filelock import Timeout

    writer = PluginStore(tmp_path / "store")
    source = _plugin_source(tmp_path)
    for version in ("1.0.0", "2.0.0"):
        writer.materialize(source, name="demo", marketplace="trusted", version=version,
                           source=_source_descriptor(source), activate=version == "1.0.0")

    def read():
        reader = PluginStore(writer.root)
        reader._mutation_lock.timeout = 0
        return [item.version for item in reader.list(active_only=True)]

    with ThreadPoolExecutor(max_workers=1) as worker:
        assert worker.submit(read).result(timeout=5) == ["1.0.0"]
        with writer._mutation_lock:
            writer.activate("demo@trusted", "2.0.0")
            with pytest.raises(Timeout):
                worker.submit(read).result(timeout=5)
        assert worker.submit(read).result(timeout=5) == ["2.0.0"]


def test_active_scan_requires_the_physical_directory_name_to_match_the_selector(tmp_path):
    store = PluginStore(tmp_path / "store")
    source = _plugin_source(tmp_path)
    record = store.materialize(source, name="demo", marketplace="trusted", version="V1.0.0",
                               source=_source_descriptor(source))
    temporary = record.path.with_name("renaming")
    record.path.rename(temporary)
    temporary.rename(record.path.with_name("v1.0.0"))

    assert store.list() == []
    assert store.list(active_only=True) == []


def test_cancelled_active_scan_releases_the_store_lock(tmp_path, monkeypatch):
    from asyncio import CancelledError

    store = PluginStore(tmp_path / "store")
    source = _plugin_source(tmp_path)
    record = store.materialize(source, name="demo", source=_source_descriptor(source))

    def interrupt(*_args, **_kwargs):
        assert store._mutation_lock.is_locked
        raise CancelledError

    with monkeypatch.context() as patch:
        patch.setattr(store, "_read_record", interrupt)
        with pytest.raises(CancelledError):
            store.list(active_only=True)
    assert not store._mutation_lock.is_locked
    assert PluginStore(store.root).list(active_only=True) == [record]
