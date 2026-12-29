"""Build command contracts, including simulated CI manifests without native execution."""
import ast
import hashlib
import io
import json
from pathlib import Path
import shutil
import tarfile

import pytest


ROOT = Path(__file__).resolve().parents[2]
WINDOWS_TARGET = "x86_64-pc-windows-msvc"
LINUX_TARGET = "x86_64-unknown-linux-gnu"
RESOURCE_FAMILIES = ("permissions/resources/execpolicy", "network/resources", "agent/code_mode_resources")


def test_linux_code_mode_extracts_only_verified_v1_members_and_cleans_failed_staging(tmp_path, monkeypatch):
    from scripts.platform import prepare_linux_code_mode as host

    root = tmp_path / "resources"
    archive = tmp_path / "fixture.tgz"
    samples = {host.BINARY: b"fixture", "codex-package.json": json.dumps({"target": host.VENDOR}).encode()}
    with tarfile.open(archive, "w:gz") as package:
        for member, data in [
            ("unselected", b"unrelated"),
            (f"package/vendor/{host.VENDOR}/bin/{host.BINARY}", samples[host.BINARY]),
            (f"package/vendor/{host.VENDOR}/codex-package.json", samples["codex-package.json"]),
        ]:
            info = tarfile.TarInfo(member)
            info.size = len(data)
            package.addfile(info, io.BytesIO(data))
    with pytest.raises(ValueError, match="archive identity"):
        host.prepare(root, archive)
    assert list(root.iterdir()) == []
    monkeypatch.setattr(host, "ARCHIVE_SHA256", host.digest(archive))
    with pytest.raises(ValueError, match="package members"):
        host.prepare(root, archive)
    assert list(root.iterdir()) == []
    for name, data in samples.items():
        monkeypatch.setitem(host.FILES, name, hashlib.sha256(data).hexdigest())
    directory = host.prepare(root, archive)
    assert directory == root / LINUX_TARGET
    receipt = json.loads((directory / "runtime.json").read_text())
    assert receipt["target"] == LINUX_TARGET and receipt["transport"] == "v1-stdio"
    assert receipt["vendor_target"] == "x86_64-unknown-linux-musl"
    assert {file.name for file in directory.iterdir()} == {*receipt["files"], "runtime.json"}
    for name, expected in receipt["files"].items():
        assert host.digest(directory / name) == expected
    with pytest.raises(FileExistsError):
        host.prepare(root, archive)


@pytest.fixture
def native_commands():
    source = ROOT / "setup.py"
    tree = ast.parse(source.read_text(encoding="utf-8"), filename=str(source))
    definitions = ast.Module(
        body=[node for node in tree.body if isinstance(node, (ast.Import, ast.ImportFrom, ast.ClassDef))],
        type_ignores=[],
    )
    namespace = {"__file__": str(source)}
    exec(compile(definitions, str(source), "exec"), namespace)
    return namespace


def stage_known_manifest_samples(directory, target):
    for resources in RESOURCE_FAMILIES:
        runtime = directory / "backend" / resources / target
        if resources == "agent/code_mode_resources":
            runtime.mkdir(parents=True)
            known = {"codex-code-mode-host": b"known native host fixture",
                "LICENSE.openai-codex": (ROOT / "backend" / resources / "aarch64-apple-darwin/LICENSE.openai-codex").read_bytes()}
            for name, contents in known.items():
                (runtime / name).write_bytes(contents)
            (runtime / "runtime.json").write_text(json.dumps({"target": target, "transport": "v1-stdio",
                "files": {name: hashlib.sha256(contents).hexdigest() for name, contents in known.items()}}), encoding="utf-8")
            continue
        source = ROOT / "backend" / resources / WINDOWS_TARGET
        shutil.copytree(source, runtime)
        manifest_path = runtime / "runtime.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        # Linux models a downloaded artifact manifest using known bytes. This
        # tests host selection and integrity; it does not execute a Linux binary.
        manifest["target"] = target
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")


@pytest.mark.parametrize("host,target", [("win-amd64", WINDOWS_TARGET), ("linux-x86_64", LINUX_TARGET)])
def test_native_build_validates_all_manifests_and_tags_the_actual_host(native_commands, tmp_path, monkeypatch, host, target):
    stage_known_manifest_samples(tmp_path, target)
    public = tmp_path / "frontend/public"
    for relative, data in (("apps/menu-settings.svg", b"<svg/>"), ("pets/codex.webp", b"RIFF-known-image"), ("theme-boot.js", b"document.documentElement.dataset.theme='light';")):
        asset = public / relative
        asset.parent.mkdir(parents=True, exist_ok=True)
        asset.write_bytes(data)
    native_commands["__file__"] = str(tmp_path / "setup.py")
    monkeypatch.setattr(native_commands["sysconfig"], "get_platform", lambda: host)
    copied = []
    monkeypatch.setattr(native_commands["build_py"], "run", lambda command: copied.append(command))
    distribution = native_commands["NativeDistribution"]()
    command = native_commands["NativeBuild"](distribution)
    command.build_lib = str(tmp_path / "build-lib")
    command.run()

    assert copied == [command]
    assert distribution.has_ext_modules()
    assert native_commands["NativeWheel"](distribution).get_tag() == ("py3", "none", host.replace("-", "_"))
    packaged = Path(command.build_lib) / "backend/public"
    for asset in public.rglob("*"):
        if asset.is_file():
            assert (packaged / asset.relative_to(public)).read_bytes() == asset.read_bytes()
    namespace = {"__file__": str(packaged.parent / "public_asset_root.py")}
    exec((packaged.parent / "public_asset_root.py").read_text(encoding="utf-8"), namespace)
    assert namespace["PUBLIC_ASSET_ROOT"] == packaged


@pytest.mark.parametrize("resources", RESOURCE_FAMILIES)
@pytest.mark.parametrize("violation", ["wrong_target", "changed_resource"])
def test_native_build_rejects_a_wrong_target_or_changed_file_before_copying(native_commands, tmp_path, monkeypatch, resources, violation):
    stage_known_manifest_samples(tmp_path, LINUX_TARGET)
    native_commands["__file__"] = str(tmp_path / "setup.py")
    monkeypatch.setattr(native_commands["sysconfig"], "get_platform", lambda: "linux-x86_64")
    copied = []
    monkeypatch.setattr(native_commands["build_py"], "run", lambda command: copied.append(command))
    runtime = tmp_path / "backend" / resources / LINUX_TARGET
    manifest_path = runtime / "runtime.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if violation == "wrong_target":
        manifest["target"] = WINDOWS_TARGET
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        message = "belongs to a different platform"
    else:
        resource = next(name for name in manifest["files"] if name.startswith("LICENSE"))
        (runtime / resource).write_bytes(b"modified resource")
        message = "Staged native resource changed"

    with pytest.raises(RuntimeError, match=message):
        native_commands["NativeBuild"](native_commands["NativeDistribution"]()).run()
    assert copied == []


@pytest.mark.parametrize("host,target,wheel_platform", [
    ("macosx-14.0-arm64", "aarch64-apple-darwin", "macosx_14_0_arm64"),
    ("linux-aarch64", "aarch64-unknown-linux-gnu", "linux_aarch64"),
])
def test_native_build_checks_mapped_platform_resources_before_copying(native_commands, tmp_path, monkeypatch, host, target, wheel_platform):
    native_commands["__file__"] = str(tmp_path / "setup.py")
    monkeypatch.setattr(native_commands["sysconfig"], "get_platform", lambda: host)
    copied = []
    monkeypatch.setattr(native_commands["build_py"], "run", lambda command: copied.append(command))
    distribution = native_commands["NativeDistribution"]()
    command = native_commands["NativeBuild"](distribution)
    command.build_lib = str(tmp_path / "build-lib")
    assert command._resolve_target(host.replace("-", "_")) == target
    assert native_commands["NativeWheel"](distribution).get_tag() == ("py3", "none", wheel_platform)
    with pytest.raises(FileNotFoundError, match=target):
        command.run()
    assert copied == []
