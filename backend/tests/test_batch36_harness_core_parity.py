"""Batch 36 W5 — Backend Harness Core Wave 2 & CODEX_HOME Isolation Parity.

Covers:
1. Strict `codex-rs/utils/home-dir/src/lib.rs` `CODEX_HOME` isolation & honoring
   semantics in `MCPServerManager.load_config()` (zero leak when `HOME` and
   `CODEX_HOME` are isolated; explicit `CODEX_HOME/config.toml` is honored).
2. `backend/network/credential_broker.py` public proxy/CA constants wired into
   `backend/services/feedback_archive.py` and `backend/terminal/stdin_authority.py`.
3. `backend/tools/command_support.py::truncate_output_to_token_budget` with
   `max_output_tokens=0` matching `codex-rs/utils/string/src/truncate.rs:28-40`
   and `truncate/tests.rs:97-103`.
"""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from backend import config_helpers
from backend.mcp.manager import MCPServerManager
from backend.network.credential_broker import (
    AWS_CA_BUNDLE_ENV_KEY,
    BROKERED_CREDENTIALS_ENV_KEY,
    CUSTOM_CA_ENV_KEYS,
    PROXY_ACTIVE_ENV_KEY,
    PROXY_ATTRIBUTION_TOKEN_ENV_KEY,
    PROXY_ENV_KEYS,
)
from backend.permissions.environment_command import EnvironmentCommandPolicy
from backend.sandbox.policy import SandboxPolicy
from backend.services import feedback_archive
from backend.terminal.stdin_authority import TerminalPolicySnapshot
from backend.tools.command_support import truncate_output_to_token_budget


# ---------------------------------------------------------------------------
# 1. Isolated HOME / CODEX_HOME MCP config behavior (codex-rs home-dir parity)
# ---------------------------------------------------------------------------


def _isolate_user_config_roots(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> tuple[Path, Path, Path]:
    fake_home = tmp_path / "home"
    state_root = tmp_path / "state"
    codex_home = tmp_path / "codex"
    fake_home.mkdir()
    state_root.mkdir()
    codex_home.mkdir()
    user_file = state_root / "settings.json"
    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.setenv("CFFIXED_USER_HOME", str(fake_home))
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state_root))
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(tmp_path / "absent-system.toml"))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "absent-managed"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "absent-requirements.toml"))
    monkeypatch.setattr(config_helpers, "STATE_ROOT", state_root)
    monkeypatch.setattr(config_helpers, "DATA_ROOT", state_root / "data")
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", user_file)
    return fake_home, state_root, codex_home


def test_isolated_home_and_codex_home_loads_no_host_mcp_servers(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    _fake_home, state_root, codex_home = _isolate_user_config_roots(monkeypatch, tmp_path)
    monkeypatch.setenv("CODEX_HOME", str(codex_home))
    mgr = MCPServerManager(config_path=state_root / "data" / ".mcp.json")
    assert mgr.load_config() == []

    # Unset CODEX_HOME falls back to isolated HOME/.codex (also empty).
    monkeypatch.delenv("CODEX_HOME", raising=False)
    assert mgr.load_config() == []


def test_explicit_codex_home_mcp_servers_are_honored(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    _fake_home, state_root, codex_home = _isolate_user_config_roots(monkeypatch, tmp_path)
    (codex_home / "config.toml").write_text(
        '[mcp_servers.sample_codex_server]\nurl = "https://example.invalid/mcp"\n',
        encoding="utf-8",
    )
    monkeypatch.setenv("CODEX_HOME", str(codex_home))
    mgr = MCPServerManager(config_path=state_root / "data" / ".mcp.json")
    configs = mgr.load_config()
    assert [cfg.name for cfg in configs] == ["sample_codex_server"]
    assert configs[0].source == "user"
    assert configs[0].url == "https://example.invalid/mcp"


# ---------------------------------------------------------------------------
# 2. credential_broker proxy/CA constants wired into feedback_archive & stdin_authority
# ---------------------------------------------------------------------------


def test_feedback_archive_uses_credential_broker_proxy_and_ca_constants(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    for key in (*PROXY_ENV_KEYS, *CUSTOM_CA_ENV_KEYS, AWS_CA_BUNDLE_ENV_KEY, "SSL_CERT_DIR"):
        monkeypatch.delenv(key, raising=False)

    ca_file = tmp_path / "ca.pem"
    ca_file.write_text("dummy", encoding="utf-8")
    ca_dir = tmp_path / "certs"
    ca_dir.mkdir()
    missing_ca = tmp_path / "missing.pem"

    monkeypatch.setenv("WS_PROXY", "wss://alice:supersecret@ws-proxy.example:8443/path")
    monkeypatch.setenv("npm_config_http_proxy", "http://npm-proxy.example:3128")
    monkeypatch.setenv("NPM_CONFIG_NOPROXY", "localhost,127.0.0.1")
    monkeypatch.setenv(PROXY_ACTIVE_ENV_KEY, "1")
    monkeypatch.setenv(BROKERED_CREDENTIALS_ENV_KEY, "raw-broker-secret-value")
    monkeypatch.setenv(PROXY_ATTRIBUTION_TOKEN_ENV_KEY, "raw-attribution-token-value")
    monkeypatch.setenv("CODEX_CA_CERTIFICATE", str(ca_file))
    monkeypatch.setenv(AWS_CA_BUNDLE_ENV_KEY, str(missing_ca))
    monkeypatch.setenv("SSL_CERT_DIR", str(ca_dir))

    text = feedback_archive.collect_connectivity_diagnostics().decode("utf-8")

    # Proxy keys from PROXY_ENV_KEYS are reported and redacted.
    assert "WS_PROXY=wss://[REDACTED]@ws-proxy.example:8443/path" in text
    assert "supersecret" not in text
    assert "npm_config_http_proxy=http://npm-proxy.example:3128" in text
    assert "NPM_CONFIG_NOPROXY=localhost,127.0.0.1" in text
    assert f"{PROXY_ACTIVE_ENV_KEY}=1" in text
    assert f"{BROKERED_CREDENTIALS_ENV_KEY}=[REDACTED]" in text
    assert "raw-broker-secret-value" not in text
    assert f"{PROXY_ATTRIBUTION_TOKEN_ENV_KEY}=[REDACTED]" in text
    assert "raw-attribution-token-value" not in text

    # CA keys from (*CUSTOM_CA_ENV_KEYS, AWS_CA_BUNDLE_ENV_KEY, "SSL_CERT_DIR") report real existence.
    assert f"CODEX_CA_CERTIFICATE={ca_file} (exists=True)" in text
    assert f"{AWS_CA_BUNDLE_ENV_KEY}={missing_ca} (exists=False)" in text
    assert f"SSL_CERT_DIR={ca_dir} (exists=True)" in text


def test_feedback_archive_reports_defaults_when_no_proxy_or_ca_set(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for key in (*PROXY_ENV_KEYS, *CUSTOM_CA_ENV_KEYS, AWS_CA_BUNDLE_ENV_KEY, "SSL_CERT_DIR"):
        monkeypatch.delenv(key, raising=False)
    text = feedback_archive.collect_connectivity_diagnostics().decode("utf-8")
    assert "(none configured)" in text
    assert "(system/certifi defaults)" in text


def test_stdin_authority_captures_all_proxy_env_keys_for_drift(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    for key in PROXY_ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("http_proxy", "http://one.example:8080")
    monkeypatch.setenv("WS_PROXY", "wss://ws.example:8443")
    monkeypatch.setenv("NPM_CONFIG_NOPROXY", "internal.local")
    monkeypatch.setenv(PROXY_ACTIVE_ENV_KEY, "1")

    base_policy = SandboxPolicy.workspace_default(tmp_path)
    snap1 = TerminalPolicySnapshot.capture(base_policy)
    captured_dict = dict(snap1.proxy_environment)
    assert captured_dict == {
        PROXY_ACTIVE_ENV_KEY: "1",
        "http_proxy": "http://one.example:8080",
        "WS_PROXY": "wss://ws.example:8443",
        "NPM_CONFIG_NOPROXY": "internal.local",
    }

    monkeypatch.setenv("WS_PROXY", "wss://other.example:8443")
    snap2 = TerminalPolicySnapshot.capture(base_policy)
    assert snap1 != snap2

    # EnvironmentCommandPolicy branch also uses PROXY_ENV_KEYS.
    env_policy = EnvironmentCommandPolicy(
        scope=SimpleNamespace(
            permission_profile=base_policy.permission_profile,
            cwd_uri=tmp_path.as_uri(),
            workspace_root_uris=(tmp_path.as_uri(),),
            identity=lambda: {"sandbox": {"permissions": {"type": "restricted"}}},
        ),
        attachment=object(),
        shell_environment_policy=SimpleNamespace(
            set_values={"https_proxy": "https://env.example:443", "WS_PROXY": "wss://env-ws.example:443"}
        ),
        env_overrides={"NPM_CONFIG_NOPROXY": "localhost"},
        timeout=None,
        allow_unsandboxed_commands=False,
    )
    env_snap = TerminalPolicySnapshot.capture(env_policy)
    assert dict(env_snap.proxy_environment) == {
        "https_proxy": "https://env.example:443",
        "WS_PROXY": "wss://env-ws.example:443",
        "NPM_CONFIG_NOPROXY": "localhost",
    }


# ---------------------------------------------------------------------------
# 3. command_support truncate_output_to_token_budget max_output_tokens=0 parity
# ---------------------------------------------------------------------------


def test_truncate_output_to_token_budget_zero_limit_matches_codex_rs() -> None:
    # Exact upstream test: codex-rs/utils/string/src/truncate/tests.rs:98-103.
    assert truncate_output_to_token_budget("abcdef", 0) == ("…2 tokens truncated…", 2, True)
    assert truncate_output_to_token_budget("", 0) == ("", 0, False)
    assert truncate_output_to_token_budget("a", 0) == ("…1 tokens truncated…", 1, True)
    assert truncate_output_to_token_budget("é", 0) == ("…1 tokens truncated…", 1, True)
    # Negative values clamp to 0 (usize floor) without raising.
    assert truncate_output_to_token_budget("abcdef", -5) == ("…2 tokens truncated…", 2, True)
    # Positive budgets remain exact.
    assert truncate_output_to_token_budget("hello", 1) == ("he…1 tokens truncated…lo", 2, True)
