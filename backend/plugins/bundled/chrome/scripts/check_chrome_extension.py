#!/usr/bin/env python3
"""Read-only diagnostics for external Chromium browser extension & Native Messaging Host."""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
CONFIG_PATH = SCRIPT_DIR / "extension-ids.json"

EXIT_OK = 0
EXIT_NOT_READY = 1
EXIT_NOT_INSTALLED = 2
EXIT_RUNTIME_ERROR = 3

PROFILE_RE = re.compile(r"^Profile (\d+)$")


def load_config() -> dict[str, Any]:
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


def normalize_platform(platform: str | None = None) -> str:
    raw = (platform or sys.platform).lower()
    if raw.startswith("darwin"):
        return "darwin"
    if raw.startswith("win"):
        return "win32"
    return "linux"


def get_expected_extension_ids(config: dict[str, Any], browser: dict[str, Any]) -> list[str]:
    override = os.environ.get("MINICODE_CHROME_EXTENSION_IDS", "").strip()
    if override:
        ids = [item.strip() for item in override.split(",") if item.strip()]
        if ids:
            return ids
    return list(browser.get("extensionIds") or config.get("extensionIds") or [])


def get_expected_host_names(config: dict[str, Any]) -> list[str]:
    override = os.environ.get("MINICODE_NATIVE_HOST_NAME", "").strip()
    if override:
        return [override]
    names: list[str] = []
    primary = str(config.get("extensionHostName") or "").strip()
    if primary:
        names.append(primary)
    for legacy in config.get("legacyExtensionHostNames") or []:
        text = str(legacy or "").strip()
        if text and text not in names:
            names.append(text)
    return names


def linux_config_home(browser: dict[str, Any], homedir: Path) -> Path:
    for var_name in browser.get("linux", {}).get("configHomeEnvironmentVariables", []):
        value = os.environ.get(var_name, "").strip()
        if value:
            return Path(value).expanduser()
    return homedir / ".config"


def resolve_user_data_dir(browser: dict[str, Any], platform: str, homedir: Path) -> Path:
    override = (
        os.environ.get("MINICODE_CHROMIUM_USER_DATA_DIR")
        or os.environ.get("CODEX_CHROMIUM_USER_DATA_DIR")
        or (
            os.environ.get("MINICODE_CHROME_USER_DATA_DIR")
            or os.environ.get("CODEX_CHROME_USER_DATA_DIR")
            if browser["browserFamily"] == "chrome"
            else None
        )
    )
    if override:
        return Path(override).expanduser().resolve()

    if platform == "darwin":
        return homedir.joinpath(*browser["macos"]["userDataDirectorySegments"])
    if platform == "win32":
        local_app_data = Path(os.environ.get("LOCALAPPDATA") or (homedir / "AppData" / "Local"))
        return local_app_data.joinpath(*browser["windows"]["userDataDirectorySegments"])
    segments = list(browser["linux"]["userDataDirectorySegments"])
    if segments and segments[0] == ".config":
        return linux_config_home(browser, homedir).joinpath(*segments[1:])
    return homedir.joinpath(*segments)


def resolve_preferences_override(browser: dict[str, Any]) -> Path | None:
    override = (
        os.environ.get("MINICODE_CHROMIUM_PREFERENCES_PATH")
        or os.environ.get("CODEX_CHROMIUM_PREFERENCES_PATH")
        or (
            os.environ.get("MINICODE_CHROME_PREFERENCES_PATH")
            or os.environ.get("CODEX_CHROME_PREFERENCES_PATH")
            if browser["browserFamily"] == "chrome"
            else None
        )
    )
    return Path(override).expanduser().resolve() if override else None


def resolve_native_host_manifest_candidates(
    browser: dict[str, Any],
    host_names: list[str],
    platform: str,
    homedir: Path,
    windows_cfg: dict[str, Any],
) -> list[Path]:
    override = (
        os.environ.get("MINICODE_NATIVE_HOST_MANIFEST_PATH")
        or os.environ.get("MINICODE_CHROMIUM_NATIVE_HOST_MANIFEST_PATH")
        or os.environ.get("CODEX_CHROMIUM_NATIVE_HOST_MANIFEST_PATH")
        or (
            os.environ.get("MINICODE_CHROME_NATIVE_HOST_MANIFEST_PATH")
            or os.environ.get("CODEX_CHROME_NATIVE_HOST_MANIFEST_PATH")
            if browser["browserFamily"] == "chrome"
            else None
        )
    )
    if override:
        return [Path(override).expanduser().resolve()]

    candidates: list[Path] = []
    if platform == "darwin":
        for rel_dir in browser["macos"]["nativeMessagingManifestDirectories"]:
            base = homedir.joinpath(*rel_dir.split("/"))
            for host_name in host_names:
                candidates.append(base / f"{host_name}.json")
    elif platform == "win32":
        rel_dir = windows_cfg.get("manifestDirectory", "AppData/Local/MiniCode/extension")
        base = homedir.joinpath(*rel_dir.split("/"))
        for host_name in host_names:
            candidates.append(base / f"{host_name}.json")
    else:
        cfg_home = linux_config_home(browser, homedir)
        for rel_dir in browser["linux"]["nativeMessagingManifestDirectories"]:
            parts = rel_dir.split("/")
            base = cfg_home.joinpath(*parts[1:]) if parts and parts[0] == ".config" else homedir.joinpath(*parts)
            for host_name in host_names:
                candidates.append(base / f"{host_name}.json")
    return candidates


def detect_browser_installed(browser: dict[str, Any], platform: str, homedir: Path) -> bool:
    if platform == "darwin":
        for app_name in browser["macos"].get("applicationNames", []):
            if (Path("/Applications") / app_name).exists() or (homedir / "Applications" / app_name).exists():
                return True
        return False
    if platform == "win32":
        roots = [
            Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")),
            Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")),
            Path(os.environ.get("LOCALAPPDATA") or (homedir / "AppData" / "Local")),
        ]
        segs = browser["windows"].get("installPathSegments", [])
        if any(root.joinpath(*segs).exists() for root in roots):
            return True
        return any(shutil.which(cmd) is not None for cmd in browser["windows"].get("commandNames", []))
    return any(shutil.which(cmd) is not None for cmd in browser["linux"].get("commands", []))


def read_json_if_present(path: Path) -> tuple[dict[str, Any] | None, str | None]:
    if not path.is_file():
        return None, None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data, None
        return None, f"{path} does not contain a JSON object"
    except Exception as exc:
        return None, f"Failed to parse {path}: {exc}"


def profile_sort_key(name: str) -> int:
    if name == "Default":
        return 0
    match = PROFILE_RE.match(name)
    return int(match.group(1)) if match else 10**9


def is_usable_profile(user_data_dir: Path, profile_dir: str) -> bool:
    if not profile_dir:
        return False
    return (user_data_dir / profile_dir / "Preferences").is_file() or (
        user_data_dir / profile_dir / "Secure Preferences"
    ).is_file()


def get_disable_reasons(raw: Any) -> list[int]:
    if isinstance(raw, list):
        return [int(x) for x in raw if isinstance(x, int)]
    if isinstance(raw, int) and raw != 0:
        return [raw]
    return []


def inspect_extension_for_profile(
    profile_path: Path,
    profile_dir: str,
    extension_id: str,
) -> dict[str, Any]:
    registered = False
    state: int | None = None
    unpacked_path: str | None = None
    disable_reasons: list[int] = []
    matched_prefs: str | None = None

    for filename in ("Secure Preferences", "Preferences"):
        prefs_path = profile_path / filename
        prefs, _err = read_json_if_present(prefs_path)
        if not prefs:
            continue
        ext_settings = prefs.get("extensions", {}).get("settings", {})
        if isinstance(ext_settings, dict) and isinstance(ext_settings.get(extension_id), dict):
            entry = ext_settings[extension_id]
            matched_prefs = str(prefs_path)
            registered = True
            raw_state = entry.get("state")
            state = int(raw_state) if isinstance(raw_state, int) else None
            raw_path = entry.get("path")
            unpacked_path = raw_path if isinstance(raw_path, str) else None
            disable_reasons = get_disable_reasons(entry.get("disable_reasons"))
            break

    extensions_dir = profile_path / "Extensions"
    extension_dir = extensions_dir / extension_id
    versions: list[str] = []
    if extension_dir.is_dir():
        versions = sorted(child.name for child in extension_dir.iterdir() if child.is_dir())

    unpacked_installed = bool(unpacked_path and Path(unpacked_path).is_dir())
    installed = len(versions) > 0 or unpacked_installed
    disabled = state == 0 or len(disable_reasons) > 0
    enabled = installed and registered and not disabled

    return {
        "extensionId": extension_id,
        "profileDirectory": profile_dir,
        "profilePath": str(profile_path),
        "preferencesPath": matched_prefs,
        "extensionsDirectory": str(extensions_dir),
        "extensionPath": str(extension_dir),
        "installed": installed,
        "registered": registered,
        "enabled": enabled,
        "disabled": disabled,
        "state": state,
        "disableReasons": disable_reasons,
        "versions": versions,
    }


def check_extension(config: dict[str, Any], browser: dict[str, Any], platform: str, homedir: Path) -> dict[str, Any]:
    extension_ids = get_expected_extension_ids(config, browser)
    prefs_override = resolve_preferences_override(browser)

    if prefs_override is not None:
        profile_path = prefs_override.parent
        user_data_dir = profile_path.parent
        profile_dirs = [profile_path.name]
        selected_profile_dir = profile_path.name
    else:
        user_data_dir = resolve_user_data_dir(browser, platform, homedir)
        if not user_data_dir.is_dir():
            return {
                "checked": True,
                "userDataDirectory": str(user_data_dir),
                "userDataDirectoryExists": False,
                "selectedProfileDirectory": None,
                "expectedExtensionIds": extension_ids,
                "installed": False,
                "enabled": False,
                "profiles": [],
                "problem": f"Browser user data directory does not exist: {user_data_dir}",
                "exitCode": EXIT_NOT_INSTALLED,
            }

        profile_dirs = sorted(
            (
                child.name
                for child in user_data_dir.iterdir()
                if child.is_dir()
                and (child.name == "Default" or PROFILE_RE.match(child.name))
                and is_usable_profile(user_data_dir, child.name)
            ),
            key=profile_sort_key,
        )
        selected_profile_dir = None
        local_state, _err = read_json_if_present(user_data_dir / "Local State")
        profile_meta = local_state.get("profile") if isinstance(local_state, dict) else None
        if isinstance(profile_meta, dict):
            last_used = profile_meta.get("last_used")
            if isinstance(last_used, str) and is_usable_profile(user_data_dir, last_used):
                selected_profile_dir = last_used
            elif isinstance(profile_meta.get("last_active_profiles"), list):
                usable = [
                    name
                    for name in profile_meta["last_active_profiles"]
                    if isinstance(name, str) and is_usable_profile(user_data_dir, name)
                ]
                if usable:
                    selected_profile_dir = sorted(usable, key=profile_sort_key)[-1]
        if selected_profile_dir is None and profile_dirs:
            selected_profile_dir = profile_dirs[-1]

    if not profile_dirs:
        return {
            "checked": True,
            "userDataDirectory": str(user_data_dir),
            "userDataDirectoryExists": True,
            "selectedProfileDirectory": None,
            "expectedExtensionIds": extension_ids,
            "installed": False,
            "enabled": False,
            "profiles": [],
            "problem": f"No Chromium profile with Preferences found in {user_data_dir}",
            "exitCode": EXIT_NOT_INSTALLED,
        }

    profiles: list[dict[str, Any]] = []
    for pdir in profile_dirs:
        ppath = prefs_override.parent if prefs_override is not None else (user_data_dir / pdir)
        statuses = [inspect_extension_for_profile(ppath, pdir, ext_id) for ext_id in extension_ids]
        best = (
            next((s for s in statuses if s["enabled"]), None)
            or next((s for s in statuses if s["installed"]), None)
            or statuses[0]
        )
        best["selected"] = pdir == selected_profile_dir
        profiles.append(best)

    selected = next((p for p in profiles if p["selected"]), profiles[0])
    installed = bool(selected["installed"])
    enabled = bool(selected["enabled"])
    if enabled:
        exit_code = EXIT_OK
        problem = None
    elif installed:
        exit_code = EXIT_NOT_READY
        problem = (
            f"Extension {selected['extensionId']} is installed in profile "
            f"'{selected['profileDirectory']}' but disabled or unregistered."
        )
    else:
        exit_code = EXIT_NOT_INSTALLED
        problem = (
            f"MiniCode browser extension not installed in selected profile "
            f"'{selected['profileDirectory']}'."
        )

    return {
        "checked": True,
        "userDataDirectory": str(user_data_dir),
        "userDataDirectoryExists": True,
        "selectedProfileDirectory": selected["profileDirectory"],
        "extensionId": selected["extensionId"],
        "expectedExtensionIds": extension_ids,
        "installed": installed,
        "enabled": enabled,
        "profiles": profiles,
        "problem": problem,
        "exitCode": exit_code,
    }


def check_native_host(
    config: dict[str, Any],
    browser: dict[str, Any],
    platform: str,
    homedir: Path,
) -> dict[str, Any]:
    extension_ids = get_expected_extension_ids(config, browser)
    host_names = get_expected_host_names(config)
    expected_origins = [f"chrome-extension://{ext_id}/" for ext_id in extension_ids]
    candidates = resolve_native_host_manifest_candidates(
        browser,
        host_names,
        platform,
        homedir,
        config.get("windowsNativeMessaging") or {},
    )
    existing = next((c for c in candidates if c.is_file()), None)
    checked_path = existing or candidates[0]

    if existing is None:
        return {
            "checked": True,
            "manifestPath": str(checked_path),
            "checkedPaths": [str(c) for c in candidates],
            "expectedHostNames": host_names,
            "expectedOrigins": expected_origins,
            "exists": False,
            "correct": False,
            "hostBinaryPath": None,
            "hostBinaryExists": False,
            "problem": f"Native Messaging Host manifest does not exist: {checked_path}",
            "exitCode": EXIT_NOT_READY,
        }

    manifest, parse_error = read_json_if_present(existing)
    if parse_error or manifest is None:
        return {
            "checked": True,
            "manifestPath": str(existing),
            "checkedPaths": [str(c) for c in candidates],
            "expectedHostNames": host_names,
            "expectedOrigins": expected_origins,
            "exists": True,
            "correct": False,
            "hostBinaryPath": None,
            "hostBinaryExists": False,
            "problem": parse_error or f"Invalid JSON manifest: {existing}",
            "exitCode": EXIT_NOT_READY,
        }

    actual_name = manifest.get("name")
    actual_type = manifest.get("type")
    host_path_raw = manifest.get("path")
    allowed_origins = manifest.get("allowed_origins")
    allowed_origins_list = allowed_origins if isinstance(allowed_origins, list) else []

    name_matches = isinstance(actual_name, str) and actual_name in host_names
    type_matches = actual_type == "stdio"
    host_binary_exists = isinstance(host_path_raw, str) and bool(host_path_raw.strip()) and Path(host_path_raw).exists()
    matched_origins = [origin for origin in expected_origins if origin in allowed_origins_list]
    missing_origins = [origin for origin in expected_origins if origin not in allowed_origins_list]
    origins_valid = len(matched_origins) > 0

    problems: list[str] = []
    if not name_matches:
        problems.append(f"manifest.name ({actual_name!r}) not in expected {host_names}")
    if not type_matches:
        problems.append(f"manifest.type ({actual_type!r}) must be 'stdio'")
    if not isinstance(host_path_raw, str) or not host_path_raw.strip():
        problems.append("manifest.path is missing")
    elif not host_binary_exists:
        problems.append(f"manifest.path target does not exist: {host_path_raw}")
    if not origins_valid:
        problems.append(f"allowed_origins does not authorize any expected extension origin ({expected_origins})")

    correct = len(problems) == 0
    return {
        "checked": True,
        "manifestPath": str(existing),
        "checkedPaths": [str(c) for c in candidates],
        "expectedHostNames": host_names,
        "actualHostName": actual_name,
        "manifestType": actual_type,
        "expectedOrigins": expected_origins,
        "allowedOrigins": allowed_origins_list,
        "missingExpectedOrigins": missing_origins,
        "hostBinaryPath": host_path_raw if isinstance(host_path_raw, str) else None,
        "hostBinaryExists": host_binary_exists,
        "exists": True,
        "nameMatches": name_matches,
        "typeMatches": type_matches,
        "correct": correct,
        "problem": "; ".join(problems) if problems else None,
        "exitCode": EXIT_OK if correct else EXIT_NOT_READY,
    }


def diagnose_browser(
    config: dict[str, Any],
    browser: dict[str, Any],
    *,
    run_extension: bool,
    run_native_host: bool,
    platform: str,
    homedir: Path,
) -> dict[str, Any]:
    browser_installed = detect_browser_installed(browser, platform, homedir)
    ext_result = check_extension(config, browser, platform, homedir) if run_extension else None
    host_result = check_native_host(config, browser, platform, homedir) if run_native_host else None

    remediation: list[str] = []
    if ext_result and not ext_result["enabled"]:
        if ext_result["installed"]:
            remediation.append(
                f"Enable the MiniCode browser extension in {browser['displayName']} ({browser['extensionManagementUrl']})."
            )
        else:
            remediation.append(
                f"Install the MiniCode browser extension for {browser['displayName']} via Settings -> Computer use."
            )
    if host_result and not host_result["correct"]:
        remediation.append(
            "Reinstall or re-enable the Chrome plugin from MiniCode Settings -> Computer use to register the Native Messaging Host manifest."
        )

    ext_ok = True if ext_result is None else bool(ext_result["enabled"])
    host_ok = True if host_result is None else bool(host_result["correct"])
    ready = ext_ok and host_ok

    if ready:
        exit_code = EXIT_OK
    elif run_extension and not run_native_host and ext_result is not None:
        exit_code = int(ext_result["exitCode"])
    elif not ext_ok and ext_result is not None and not ext_result["installed"]:
        exit_code = EXIT_NOT_INSTALLED if not run_native_host else EXIT_NOT_READY
    else:
        exit_code = EXIT_NOT_READY

    return {
        "browserFamily": browser["browserFamily"],
        "browserName": browser["displayName"],
        "platform": platform,
        "browserAppInstalled": browser_installed,
        "extensionManagementUrl": browser.get("extensionManagementUrl"),
        "ready": ready,
        "ok": ready,
        "extension": ext_result,
        "nativeHost": host_result,
        "remediation": remediation,
        "exitCode": exit_code,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Read-only diagnostics for Chromium extension & Native Messaging Host."
    )
    parser.add_argument(
        "--browser",
        default="chrome",
        help="Browser family: chrome, edge, brave, opera, vivaldi, or all (default: chrome)",
    )
    parser.add_argument("--check-extension", action="store_true", help="Only check extension install/enabled state")
    parser.add_argument("--check-native-host", action="store_true", help="Only check Native Messaging Host manifest")
    parser.add_argument("--json", action="store_true", help="Emit structured JSON output")
    args = parser.parse_args(argv)

    config = load_config()
    all_browsers = config.get("browserDiagnostics") or []
    family = args.browser.strip().lower()
    if family == "all":
        targets = all_browsers
    else:
        targets = [b for b in all_browsers if b.get("browserFamily") == family]
        if not targets:
            print(f"Unsupported browser family: {args.browser}", file=sys.stderr)
            return EXIT_RUNTIME_ERROR

    run_ext = args.check_extension or (not args.check_extension and not args.check_native_host)
    run_host = args.check_native_host or (not args.check_extension and not args.check_native_host)
    platform = normalize_platform()
    homedir = Path.home()

    results = [
        diagnose_browser(
            config,
            browser,
            run_extension=run_ext,
            run_native_host=run_host,
            platform=platform,
            homedir=homedir,
        )
        for browser in targets
    ]

    if len(results) == 1:
        payload: dict[str, Any] = results[0]
        exit_code = int(results[0]["exitCode"])
    else:
        all_ready = all(item["ready"] for item in results)
        exit_code = EXIT_OK if all_ready else EXIT_NOT_READY
        payload = {
            "ok": all_ready,
            "ready": all_ready,
            "platform": platform,
            "browsers": results,
            "exitCode": exit_code,
        }

    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
    else:
        for item in results:
            print(f"Browser: {item['browserName']} ({item['browserFamily']})")
            print(f"  Ready: {'yes' if item['ready'] else 'no'}")
            if item["extension"]:
                ext = item["extension"]
                print(
                    f"  Extension: installed={'yes' if ext['installed'] else 'no'}, "
                    f"enabled={'yes' if ext['enabled'] else 'no'} "
                    f"(profile={ext['selectedProfileDirectory'] or 'none'})"
                )
                if ext["problem"]:
                    print(f"    Problem: {ext['problem']}")
            if item["nativeHost"]:
                host = item["nativeHost"]
                print(
                    f"  Native Host: exists={'yes' if host['exists'] else 'no'}, "
                    f"correct={'yes' if host['correct'] else 'no'} ({host['manifestPath']})"
                )
                if host["problem"]:
                    print(f"    Problem: {host['problem']}")
            for step in item["remediation"]:
                print(f"  Next step: {step}")

    return exit_code


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(EXIT_RUNTIME_ERROR)
