import json
from pathlib import Path
from runpy import run_path
import tomllib

from packaging.markers import default_environment
from packaging.requirements import Requirement
from packaging.utils import canonicalize_name


def test_desktop_package_has_windows_builder_scripts() -> None:
    package_json = json.loads(Path("desktop/package.json").read_text(encoding="utf-8"))
    scripts = package_json.get("scripts", {})
    build = package_json.get("build", {})
    build_resources_dir = Path("desktop") / build.get("directories", {}).get("buildResources", "build")

    assert "dist:win" in scripts
    assert "pack:dir" in scripts
    assert "electron-builder" in json.dumps(package_json)
    assert package_json.get("author")
    assert build.get("appId")
    assert build.get("icon") == "build/icon.ico"
    assert build.get("win", {}).get("target")
    assert "nsis" in json.dumps(build).lower()
    assert build_resources_dir.exists()
    assert (Path("desktop/build/icon.ico")).exists()


def test_desktop_package_includes_required_shell_modules_and_sidecar() -> None:
    package_json = json.loads(Path("desktop/package.json").read_text(encoding="utf-8"))
    build_files = set(package_json.get("build", {}).get("files", []))

    for required in {
        "backend-sidecar.js",
        "remote-host.js",
        "remote-desktop.js",
        "cdp-bridge.js",
        "crash-reporter.js",
        "ipc-handlers.js",
        "pty-manager.js",
        "security.js",
        "utils.js",
        "window-manager.js",
    }:
        assert required in build_files

    assert "crash-reporter.test.js" in package_json.get("scripts", {}).get("test:unit", "")


def test_macos_backend_preflight_checks_the_selected_interpreter_and_active_dependencies() -> None:
    verify = run_path("desktop/scripts/verify-macos-backend.py")["dependency_errors"]
    assert not verify({"requires-python": ">=3.11", "dependencies": [
        "packaging", "minicode-missing-fixture; sys_platform == 'unused'",
    ]})
    errors = verify({"requires-python": ">=999", "dependencies": ["packaging>=999", "minicode-missing-fixture"]})
    assert len(errors) == 3
    assert errors[0].startswith("Python >=999 (found ")
    assert errors[1].startswith("packaging>=999 (found ")
    assert errors[2] == "minicode-missing-fixture (missing)"


def test_embedded_python_lock_covers_declared_windows_runtime_dependencies() -> None:
    environment = default_environment() | {
        "sys_platform": "win32",
        "platform_system": "Windows",
        "os_name": "nt",
        "python_version": "3.11",
        "python_full_version": "3.11.9",
        "implementation_name": "cpython",
        "platform_python_implementation": "CPython",
    }
    project = tomllib.loads(Path("pyproject.toml").read_text(encoding="utf-8"))
    locked = [
        Requirement(line)
        for line in Path("desktop/requirements-sidecar.lock").read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]
    locked_by_name = {
        canonicalize_name(requirement.name): requirement
        for requirement in locked
        if requirement.marker is None or requirement.marker.evaluate(environment)
    }

    for declaration in project["project"]["dependencies"]:
        required = Requirement(declaration)
        if required.marker is not None and not required.marker.evaluate(environment):
            continue
        name = canonicalize_name(required.name)
        assert name in locked_by_name, f"Desktop runtime is missing {required}"
        pinned = locked_by_name[name]
        specifiers = list(pinned.specifier)
        assert len(specifiers) == 1 and specifiers[0].operator == "==", f"Desktop runtime must pin {pinned}"
        assert specifiers[0].version in required.specifier, f"Desktop runtime {pinned} violates {required}"
        assert required.extras <= pinned.extras, f"Desktop runtime {pinned} omits extras from {required}"


def test_pdf_frame_csp_allows_only_local_backend_frames() -> None:
    index = Path("frontend/index.html").read_text(encoding="utf-8")
    csp = index.split('Content-Security-Policy" content="', 1)[1].split('"', 1)[0]
    frame_policy = next(part.strip() for part in csp.split(";") if part.strip().startswith("frame-src"))

    assert "http://localhost:*" in frame_policy
    assert "http://127.0.0.1:*" in frame_policy
    assert "https:" not in frame_policy
    assert "http:" not in frame_policy.split()


def test_release_workflow_builds_the_update_bundle_with_optional_signing() -> None:
    workflow = Path(".github/workflows/release-windows.yml").read_text(encoding="utf-8")
    ci_workflow = Path(".github/workflows/ci.yml").read_text(encoding="utf-8")
    build_config = Path("desktop/release-build.config.cjs").read_text(encoding="utf-8")
    package = json.loads(Path("desktop/package.json").read_text(encoding="utf-8"))
    updater = Path("desktop/updater.js").read_text(encoding="utf-8")

    assert "workflow_call:" in ci_workflow
    assert "uses: ./.github/workflows/ci.yml" in workflow
    assert "needs: validation" in workflow
    assert "npm run test:packaged" in workflow
    # The installer, latest.yml and the blockmap ship whether or not a certificate exists.
    assert "latest.yml" in workflow
    assert "*.blockmap" in workflow
    assert "SHA256SUMS.txt" in workflow
    assert "MINICODE_UPDATE_FEED_URL" in workflow
    assert "releases/latest/download" in workflow
    # Signing is optional: a certificate is verified when present, never required.
    assert "refusing unsigned release" not in workflow
    assert "Get-AuthenticodeSignature" in workflow
    assert "CSC_IDENTITY_AUTO_DISCOVERY" in workflow
    assert "MINICODE_CODE_SIGNING" in workflow
    assert "--config release-build.config.cjs" in package["scripts"]["dist:win"]
    installer_arguments = package["scripts"]["dist:win"].split("electron-builder ", 1)[1]
    assert installer_arguments in workflow
    assert installer_arguments.endswith("--publish never")
    assert workflow.index("npm run predist:win") < workflow.index("npm run prepare:windows") < workflow.index("Prepare signing certificate")
    assert "finally {" in workflow and "Remove-Item -LiteralPath $certificatePath" in workflow
    assert "CSC_LINK=$certificatePath" not in workflow
    assert "verify-windows-release.js" in workflow and "$verified.binaries" in workflow
    assert "$publisher -cne $verified.publisher" in workflow
    assert "desktop/release/*.yml" not in workflow
    assert workflow.count("desktop/release/latest.yml") == 2
    # Unsigned builds drop publisherName from the update metadata and carry a marker
    # the updater reads to switch its verification policy.
    assert "verifyUpdateCodeSignature: false" in build_config
    assert "UNSIGNED_BUILD" in build_config
    assert Path("desktop/build/UNSIGNED_BUILD").is_file()
    assert "UNSIGNED_BUILD" in updater
    assert "verifyUpdateCodeSignature = async () => null" in updater
    assert "autoDownloadUpdates" in updater


def test_release_publishes_only_verified_tags_with_explicit_manual_consent() -> None:
    workflow = Path(".github/workflows/release-windows.yml").read_text(encoding="utf-8")
    build, publish = workflow.split("\n  publish:\n", 1)
    assert "contents: write" not in build
    assert "github.event_name != 'push' || !github.event.deleted" in build
    assert "if: github.ref_type == 'tag' || inputs.publish" in build
    assert 'os.environ["GITHUB_REF"] != f"refs/tags/v{version}"' in build
    assert build.index("Verify release version matches tag") < build.index("Prepare signing certificate")
    assert build.index("npm run test:packaged") < build.index("Upload release bundle")
    assert "needs: windows" in publish
    assert "if: github.ref_type == 'tag' && (github.event_name == 'push' || inputs.publish)" in publish
    assert "contents: write" in publish
    assert "actions/checkout" not in publish
    assert "actions/download-artifact" in publish
    assert publish.index("sha256sum --check --strict SHA256SUMS.txt") < publish.index("action-gh-release")
    assert "tag_name: ${{ github.ref_name }}" in publish
    assert "github.run_number" not in publish
    assert "fail_on_unmatched_files: true" in publish


def test_both_windows_workflows_prepare_the_pinned_build_inputs() -> None:
    toolchain = tomllib.loads(Path("desktop/native-execpolicy/rust-toolchain.toml").read_text(encoding="utf-8"))["toolchain"]["channel"]
    assert toolchain == "1.95.0"
    for runtime in ("execpolicy", "network", "windows-sandbox"):
        assert toolchain in Path(f"desktop/scripts/prepare-{runtime}-runtime.ps1").read_text(encoding="utf-8")
    network_script = Path("desktop/scripts/prepare-network-runtime.py").read_text(encoding="utf-8")
    sandbox_script = Path("desktop/scripts/prepare-windows-sandbox-runtime.ps1").read_text(encoding="utf-8")
    source_commit = next(line.split('"')[1] for line in network_script.splitlines() if line.startswith("SOURCE_COMMIT = "))
    assert f'DEFAULT_RUST_TOOLCHAIN = "{toolchain}"' in network_script
    for name in ("release-windows", "build-windows-unsigned"):
        workflow = Path(f".github/workflows/{name}.yml").read_text(encoding="utf-8")
        assert f'toolchain: "{toolchain}"' in workflow
        assert f"ref: {source_commit}" in workflow
        assert "path: .tmp/codex-src" in workflow
        assert "actions/setup-python@v5" in workflow
        assert "cargo fetch --locked" in workflow
        assert "python -m pip install -e ." in workflow
        assert "submodule update --init --depth 1 -- vendor/vscode" in workflow
        assert "node-version-file: vendor/vscode/.nvmrc" in workflow
        assert "pnpm install --frozen-lockfile" in workflow
    assert sandbox_script.index("$cargo.Source fetch") < sandbox_script.index("$cargo.Source build --offline")


def test_desktop_startup_failure_surface_exists_and_is_wired() -> None:
    main_source = Path("desktop/main.js").read_text(encoding="utf-8")
    ipc_handlers = Path("desktop/ipc-handlers.js").read_text(encoding="utf-8")
    error_html = Path("desktop/startup-error.html")
    error_preload = Path("desktop/startup-error-preload.js")

    assert "startup-error.html" in main_source
    assert "createStartupFailureWindow" in main_source
    assert 'ipcMain.handle("minicode:startup:retry"' in ipc_handlers
    assert 'ipcMain.handle("minicode:startup:quit"' in ipc_handlers
    assert 'ipcMain.handle("minicode:startup:getState", withStartupSender("minicode:startup:getState"' in ipc_handlers
    assert "startupFailureState,\n    getDesktopLogPath" not in ipc_handlers
    assert error_html.exists()
    assert error_preload.exists()

    page_source = error_html.read_text(encoding="utf-8")
    assert 'id="retry"' in page_source
    assert 'id="quit"' in page_source
    assert 'src="./startup-error.js"' in page_source


def test_frontend_build_defaults_to_file_safe_relative_assets() -> None:
    vite_config = Path("frontend/vite.config.ts").read_text(encoding="utf-8")

    assert 'base: "./"' in vite_config
    assert 'base: useRelativeBase ? "./" : "/"' not in vite_config


def test_desktop_diagnostics_declares_private_beta_safety_defaults() -> None:
    main_source = Path("desktop/main.js").read_text(encoding="utf-8")

    assert "channel: crashReporting.getReleaseChannel()" in main_source
    assert "windows_private_beta" not in main_source
    assert 'capabilitySource: "runtime.capabilities.inspect"' in main_source


def test_unsigned_windows_workflow_is_manual_and_never_publishes_releases() -> None:
    workflow = Path(".github/workflows/build-windows-unsigned.yml").read_text(encoding="utf-8")
    unsigned_config = Path("desktop/unsigned-build.config.cjs").read_text(encoding="utf-8")
    updater = Path("desktop/updater.js").read_text(encoding="utf-8")
    package = json.loads(Path("desktop/package.json").read_text(encoding="utf-8"))

    assert "workflow_dispatch:" in workflow
    assert "push:" not in workflow
    assert "contents: read" in workflow
    assert "actions/upload-artifact@v4" in workflow
    assert "action-gh-release" not in workflow
    assert "release-unsigned" in unsigned_config
    assert "signExecutable: false" in unsigned_config
    assert "publish: []" in unsigned_config
    assert "UNSIGNED_TEST_BUILD" in unsigned_config
    assert "UNSIGNED_TEST_BUILD" in updater
    assert 'emit("disabled"' in updater
    assert "dist:win:unsigned" in package["scripts"]
    assert "--publish never" in package["scripts"]["dist:win:unsigned"]
    assert "secrets." not in workflow
    assert "*.blockmap" not in workflow
    assert Path("desktop/build/UNSIGNED_TEST_BUILD").is_file()
    scripts = package["scripts"]
    assert scripts["predist:win:unsigned"] == "npm run predist:win"
    assert "runtime:official-agents" in scripts["predist:win"]
    assert "runtime:vscode-workbench" in scripts["predist:win"]
    for target in ("dist:win:unsigned", "dist:win", "pack:dir"):
        assert scripts[target].startswith("npm run prepare:windows && ")
    assert "npm run build:frontend:release" in scripts["prepare:windows"]
    assert "npm run runtime:app-server:win" in scripts["prepare:windows"]
    assert "npm run runtime:code-mode:win" in scripts["prepare:windows"]
    assert "npm run test:source-access-inputs:native" in scripts["runtime:app-server:win"]
