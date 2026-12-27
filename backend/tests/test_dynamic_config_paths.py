"""Regression tests for dynamic config-home and TeX Live path resolution."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

from fastapi import Response

from backend.agent.user_instructions import canonical_user_instructions_path
from backend.api import routes_llm
from backend.api.models import PersonalizationUpdateRequest
from backend.services import (
    code_navigation_settings,
    git_settings_service,
    worktree_settings_service,
)
from backend.skills import marketplace


_LATEX_SCRIPTS_DIR = (
    Path(__file__).resolve().parents[1] / "plugins" / "bundled" / "latex" / "scripts"
)


def _load_latex_modules():
    scripts_dir = str(_LATEX_SCRIPTS_DIR)
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    import detect_texlive
    import install_texlive

    return detect_texlive, install_texlive


def test_dynamic_minicode_config_dir_redirects_all_resolvers_and_io(tmp_path, monkeypatch):
    # Clear conftest seam overrides so we exercise the real dynamic default path.
    monkeypatch.setattr(routes_llm, "USER_INSTRUCTIONS_FILE", None)
    monkeypatch.setattr(code_navigation_settings, "CODE_NAVIGATION_PREFERENCES_FILE", None)
    monkeypatch.setattr(git_settings_service, "GIT_PREFERENCES_FILE", None)
    monkeypatch.setattr(worktree_settings_service, "WORKTREE_PREFERENCES_FILE", None)
    monkeypatch.setattr(worktree_settings_service, "MANAGED_WORKTREES_FILE", None)
    monkeypatch.setattr(marketplace, "USER_SKILLS_DIR", None)

    config_a = tmp_path / "config-a"
    config_b = tmp_path / "config-b"
    config_a.mkdir()
    config_b.mkdir()

    # Phase A: write through every service into config_a.
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(config_a))

    expected_inst_a = canonical_user_instructions_path(config_a)
    assert routes_llm._user_instructions_file() == expected_inst_a
    payload_a = routes_llm.update_personalization_settings_api(
        PersonalizationUpdateRequest(instructions="rule from A"), Response()
    )
    assert Path(payload_a["path"]) == expected_inst_a
    assert expected_inst_a.read_text(encoding="utf-8") == "rule from A"

    expected_codenav_a = config_a / "code-navigation-preferences.json"
    assert code_navigation_settings._code_navigation_preferences_file() == expected_codenav_a
    store_a = code_navigation_settings.CodeNavigationStoreModel(
        hosts={"local": code_navigation_settings.HostCodeNavigationPreferences(enabled=False)}
    )
    code_navigation_settings._write_store(store_a)
    assert expected_codenav_a.is_file()
    assert code_navigation_settings.check_code_navigation_enabled(tmp_path, "python") == (
        False,
        "global_disabled",
    )

    expected_git_a = config_a / "git-preferences.json"
    assert git_settings_service._git_preferences_file() == expected_git_a
    git_settings_service.update_git_preferences(
        git_settings_service.GitPreferences(branch_prefix="alpha/")
    )
    assert expected_git_a.is_file()
    assert git_settings_service.get_git_preferences().branch_prefix == "alpha/"

    expected_wt_prefs_a = config_a / "worktree-preferences.json"
    expected_wt_reg_a = config_a / "managed-worktrees.json"
    assert worktree_settings_service._worktree_preferences_file() == expected_wt_prefs_a
    assert worktree_settings_service._managed_worktrees_file() == expected_wt_reg_a
    assert worktree_settings_service.default_worktree_root() == (config_a / "worktrees").resolve()
    worktree_settings_service.update_worktree_preferences(
        worktree_settings_service.WorktreePreferences(keep_count=7)
    )
    assert expected_wt_prefs_a.is_file()
    repo_root = tmp_path / "repo"
    repo_root.mkdir()
    wt_a = (config_a / "worktrees" / "wt-a").resolve()
    wt_a.mkdir(parents=True)
    worktree_settings_service.register_managed_worktree(wt_a, repo_root, branch="alpha/wt-a")
    assert expected_wt_reg_a.is_file()
    assert worktree_settings_service.managed_worktree_record(wt_a) is not None

    skill_src = tmp_path / "skill-src"
    skill_src.mkdir()
    (skill_src / "SKILL.md").write_text(
        "---\nname: dynamic-demo\ndescription: demo skill\n---\nBody\n",
        encoding="utf-8",
    )
    expected_skills_a = config_a / "skills"
    assert marketplace._user_skills_dir() == expected_skills_a
    imported_a = marketplace.import_local_skill(skill_src)
    assert Path(imported_a["path"]) == expected_skills_a / "dynamic-demo" / "SKILL.md"
    assert marketplace.user_skill_uninstall_name(imported_a["path"]) == "dynamic-demo"

    # Phase B: switch MINICODE_CONFIG_DIR to config_b AFTER import.
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(config_b))

    expected_inst_b = canonical_user_instructions_path(config_b)
    assert routes_llm._user_instructions_file() == expected_inst_b
    assert routes_llm.get_personalization_settings_api(Response())["instructions"] == ""
    payload_b = routes_llm.update_personalization_settings_api(
        PersonalizationUpdateRequest(instructions="rule from B"), Response()
    )
    assert Path(payload_b["path"]) == expected_inst_b
    assert expected_inst_b.read_text(encoding="utf-8") == "rule from B"
    assert expected_inst_a.read_text(encoding="utf-8") == "rule from A"

    expected_codenav_b = config_b / "code-navigation-preferences.json"
    assert code_navigation_settings._code_navigation_preferences_file() == expected_codenav_b
    assert code_navigation_settings.check_code_navigation_enabled(tmp_path, "python") == (
        True,
        None,
    )
    code_navigation_settings._write_store(code_navigation_settings.CodeNavigationStoreModel())
    assert expected_codenav_b.is_file()

    expected_git_b = config_b / "git-preferences.json"
    assert git_settings_service._git_preferences_file() == expected_git_b
    assert git_settings_service.get_git_preferences().branch_prefix == "codex/"
    git_settings_service.update_git_preferences(
        git_settings_service.GitPreferences(branch_prefix="beta/")
    )
    assert expected_git_b.is_file()
    assert json.loads(expected_git_a.read_text(encoding="utf-8"))["branch_prefix"] == "alpha/"

    expected_wt_prefs_b = config_b / "worktree-preferences.json"
    expected_wt_reg_b = config_b / "managed-worktrees.json"
    assert worktree_settings_service._worktree_preferences_file() == expected_wt_prefs_b
    assert worktree_settings_service._managed_worktrees_file() == expected_wt_reg_b
    assert worktree_settings_service.default_worktree_root() == (config_b / "worktrees").resolve()
    assert worktree_settings_service.get_worktree_preferences().keep_count == 15
    assert worktree_settings_service.managed_worktree_record(wt_a) is None
    worktree_settings_service.update_worktree_preferences(
        worktree_settings_service.WorktreePreferences(keep_count=3)
    )
    assert expected_wt_prefs_b.is_file()
    assert json.loads(expected_wt_prefs_a.read_text(encoding="utf-8"))["keep_count"] == 7

    expected_skills_b = config_b / "skills"
    assert marketplace._user_skills_dir() == expected_skills_b
    assert marketplace.user_skill_uninstall_name(imported_a["path"]) is None
    imported_b = marketplace.import_local_skill(skill_src)
    assert Path(imported_b["path"]) == expected_skills_b / "dynamic-demo" / "SKILL.md"
    assert marketplace.user_skill_uninstall_name(imported_b["path"]) == "dynamic-demo"


def test_dynamic_home_redirects_config_and_texlive_resolvers(tmp_path, monkeypatch):
    detect_texlive, install_texlive = _load_latex_modules()

    monkeypatch.setattr(routes_llm, "USER_INSTRUCTIONS_FILE", None)
    monkeypatch.setattr(code_navigation_settings, "CODE_NAVIGATION_PREFERENCES_FILE", None)
    monkeypatch.setattr(git_settings_service, "GIT_PREFERENCES_FILE", None)
    monkeypatch.setattr(worktree_settings_service, "WORKTREE_PREFERENCES_FILE", None)
    monkeypatch.setattr(worktree_settings_service, "MANAGED_WORKTREES_FILE", None)
    monkeypatch.setattr(marketplace, "USER_SKILLS_DIR", None)
    monkeypatch.setattr(detect_texlive, "MANAGED_ROOT", None)
    monkeypatch.setattr(detect_texlive, "LEGACY_MANAGED_ROOT", None)
    monkeypatch.setattr(install_texlive, "DEFAULT_TARGET_ROOT", None)
    monkeypatch.delenv("MINICODE_CONFIG_DIR", raising=False)

    for label in ("home-a", "home-b"):
        fake_home = tmp_path / label
        fake_home.mkdir()
        monkeypatch.setenv("HOME", str(fake_home))

        expected_cfg = (fake_home / ".minicode").resolve()
        assert routes_llm._user_instructions_file() == canonical_user_instructions_path(expected_cfg)
        assert (
            code_navigation_settings._code_navigation_preferences_file()
            == expected_cfg / "code-navigation-preferences.json"
        )
        assert git_settings_service._git_preferences_file() == expected_cfg / "git-preferences.json"
        assert (
            worktree_settings_service._worktree_preferences_file()
            == expected_cfg / "worktree-preferences.json"
        )
        assert (
            worktree_settings_service._managed_worktrees_file()
            == expected_cfg / "managed-worktrees.json"
        )
        assert marketplace._user_skills_dir() == expected_cfg / "skills"

        expected_managed = fake_home / ".cache" / "minicode-runtimes" / "minicode-texlive"
        expected_legacy = fake_home / ".cache" / "codex-runtimes" / "codex-texlive"
        managed_bin = expected_managed / "full" / "bin" / "universal-darwin"
        legacy_bin = expected_legacy / "2024" / "bin" / "universal-darwin"
        managed_bin.mkdir(parents=True)
        legacy_bin.mkdir(parents=True)

        assert detect_texlive.managed_root() == expected_managed
        assert detect_texlive.legacy_managed_root() == expected_legacy
        known = detect_texlive.discover_known_bin_dirs()
        assert os.path.normpath(os.fspath(managed_bin)) in known
        assert os.path.normpath(os.fspath(legacy_bin)) in known
        assert install_texlive.default_target_root() == expected_managed / "full"

        profile_path = tmp_path / f"{label}.profile"
        install_texlive.write_profile(profile_path, expected_managed / "full")
        profile_text = profile_path.read_text(encoding="utf-8")
        assert f"TEXMFCONFIG {expected_managed / 'texmf-config'}" in profile_text
        assert f"TEXMFVAR {expected_managed / 'texmf-var'}" in profile_text


def test_monkeypatch_seams_override_dynamic_resolution(tmp_path, monkeypatch):
    detect_texlive, install_texlive = _load_latex_modules()

    override_root = tmp_path / "seam-overrides"
    override_root.mkdir()
    default_cfg = tmp_path / "default-cfg"
    default_home = tmp_path / "default-home"
    default_cfg.mkdir()
    default_home.mkdir()
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(default_cfg))
    monkeypatch.setenv("HOME", str(default_home))

    seams = [
        (routes_llm, "USER_INSTRUCTIONS_FILE", routes_llm._user_instructions_file, override_root / "AGENTS.md"),
        (
            code_navigation_settings,
            "CODE_NAVIGATION_PREFERENCES_FILE",
            code_navigation_settings._code_navigation_preferences_file,
            override_root / "codenav.json",
        ),
        (
            git_settings_service,
            "GIT_PREFERENCES_FILE",
            git_settings_service._git_preferences_file,
            override_root / "git.json",
        ),
        (
            worktree_settings_service,
            "WORKTREE_PREFERENCES_FILE",
            worktree_settings_service._worktree_preferences_file,
            override_root / "wt.json",
        ),
        (
            worktree_settings_service,
            "MANAGED_WORKTREES_FILE",
            worktree_settings_service._managed_worktrees_file,
            override_root / "wt-reg.json",
        ),
        (marketplace, "USER_SKILLS_DIR", marketplace._user_skills_dir, override_root / "skills"),
        (detect_texlive, "MANAGED_ROOT", detect_texlive.managed_root, override_root / "texlive"),
        (
            detect_texlive,
            "LEGACY_MANAGED_ROOT",
            detect_texlive.legacy_managed_root,
            override_root / "legacy-texlive",
        ),
    ]

    for mod, attr, resolver, override_path in seams:
        monkeypatch.setattr(mod, attr, override_path)
        assert resolver() == override_path

    # install_texlive.default_target_root() follows detect_texlive.MANAGED_ROOT seam too.
    assert install_texlive.default_target_root() == override_root / "texlive" / "full"
    monkeypatch.setattr(install_texlive, "DEFAULT_TARGET_ROOT", override_root / "custom-target")
    assert install_texlive.default_target_root() == override_root / "custom-target"

    # Resetting seams to None immediately restores dynamic resolution.
    for mod, attr, resolver, _ in seams:
        monkeypatch.setattr(mod, attr, None)
        assert not str(resolver()).startswith(str(override_root))
    monkeypatch.setattr(install_texlive, "DEFAULT_TARGET_ROOT", None)
    assert install_texlive.default_target_root() == (
        default_home / ".cache" / "minicode-runtimes" / "minicode-texlive" / "full"
    )


def test_import_time_defaults_are_none_and_redirect_in_fresh_subprocess(tmp_path):
    cfg_a = tmp_path / "sub-cfg-a"
    cfg_b = tmp_path / "sub-cfg-b"
    home_a = tmp_path / "sub-home-a"
    home_b = tmp_path / "sub-home-b"
    for directory in (cfg_a, cfg_b, home_a, home_b):
        directory.mkdir()

    script = (
        "import os, sys\n"
        "from pathlib import Path\n"
        "sys.path.insert(0, os.environ['LATEX_SCRIPTS'])\n"
        "from backend.api import routes_llm\n"
        "from backend.services import code_navigation_settings, git_settings_service, worktree_settings_service\n"
        "from backend.skills import marketplace\n"
        "import detect_texlive, install_texlive\n"
        "for value in (\n"
        "    routes_llm.USER_INSTRUCTIONS_FILE,\n"
        "    code_navigation_settings.CODE_NAVIGATION_PREFERENCES_FILE,\n"
        "    git_settings_service.GIT_PREFERENCES_FILE,\n"
        "    worktree_settings_service.WORKTREE_PREFERENCES_FILE,\n"
        "    worktree_settings_service.MANAGED_WORKTREES_FILE,\n"
        "    marketplace.USER_SKILLS_DIR,\n"
        "    detect_texlive.MANAGED_ROOT,\n"
        "    detect_texlive.LEGACY_MANAGED_ROOT,\n"
        "    install_texlive.DEFAULT_TARGET_ROOT,\n"
        "):\n"
        "    assert value is None, f'Expected None seam default, got {value!r}'\n"
        "os.environ['MINICODE_CONFIG_DIR'] = os.environ['CFG_A']\n"
        "os.environ['HOME'] = os.environ['HOME_A']\n"
        "assert str(routes_llm._user_instructions_file()).startswith(os.environ['CFG_A'])\n"
        "assert str(code_navigation_settings._code_navigation_preferences_file()).startswith(os.environ['CFG_A'])\n"
        "assert str(git_settings_service._git_preferences_file()).startswith(os.environ['CFG_A'])\n"
        "assert str(worktree_settings_service._worktree_preferences_file()).startswith(os.environ['CFG_A'])\n"
        "assert str(worktree_settings_service._managed_worktrees_file()).startswith(os.environ['CFG_A'])\n"
        "assert str(marketplace._user_skills_dir()).startswith(os.environ['CFG_A'])\n"
        "assert str(detect_texlive.managed_root()).startswith(os.environ['HOME_A'])\n"
        "assert str(detect_texlive.legacy_managed_root()).startswith(os.environ['HOME_A'])\n"
        "assert str(install_texlive.default_target_root()).startswith(os.environ['HOME_A'])\n"
        "os.environ['MINICODE_CONFIG_DIR'] = os.environ['CFG_B']\n"
        "os.environ['HOME'] = os.environ['HOME_B']\n"
        "assert str(routes_llm._user_instructions_file()).startswith(os.environ['CFG_B'])\n"
        "assert str(code_navigation_settings._code_navigation_preferences_file()).startswith(os.environ['CFG_B'])\n"
        "assert str(git_settings_service._git_preferences_file()).startswith(os.environ['CFG_B'])\n"
        "assert str(worktree_settings_service._worktree_preferences_file()).startswith(os.environ['CFG_B'])\n"
        "assert str(worktree_settings_service._managed_worktrees_file()).startswith(os.environ['CFG_B'])\n"
        "assert str(marketplace._user_skills_dir()).startswith(os.environ['CFG_B'])\n"
        "assert str(detect_texlive.managed_root()).startswith(os.environ['HOME_B'])\n"
        "assert str(detect_texlive.legacy_managed_root()).startswith(os.environ['HOME_B'])\n"
        "assert str(install_texlive.default_target_root()).startswith(os.environ['HOME_B'])\n"
        "print('OK')\n"
    )
    repo_root = Path(__file__).resolve().parents[2]
    env = {
        **os.environ,
        "PYTHONPATH": str(repo_root),
        "LATEX_SCRIPTS": str(_LATEX_SCRIPTS_DIR),
        "CFG_A": str(cfg_a),
        "CFG_B": str(cfg_b),
        "HOME_A": str(home_a),
        "HOME_B": str(home_b),
        "MINICODE_CONFIG_DIR": str(cfg_a),
        "HOME": str(home_a),
    }
    completed = subprocess.run(
        [sys.executable, "-c", script],
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert completed.returncode == 0, completed.stderr or completed.stdout
    assert completed.stdout.strip() == "OK"
