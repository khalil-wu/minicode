"""Batch 35 W5 parity tests for backend harness core, doctor/official-agents proxy env, and codex-rs alignment."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

from backend.agent.compaction import COMPACTION_USER_INPUT_MAX_TOKENS, retain_user_inputs
from backend.agent.guardian.truncation import truncate_guardian_text
from backend.agent.instruction_discovery import (
    AGENTS_MD_SEPARATOR,
    INSTRUCTIONS_MAX_BYTES,
    PROJECT_DOC_BUDGET_GUIDANCE,
    SHARED_INSTRUCTIONS_FILENAME,
    SHARED_INSTRUCTIONS_OVERRIDE_FILENAME,
    _instruction_candidates,
    _normalize_project_doc_fallback_filenames,
)
from backend.llm.base import LLMMessage
from backend.network.credential_broker import (
    AWS_CA_BUNDLE_ENV_KEY,
    BROKERED_CREDENTIALS_ENV_KEY,
    CODEX_PROXY_GIT_SSH_COMMAND_MARKER,
    CUSTOM_CA_ENV_KEYS,
    GIT_SSH_COMMAND_ENV_KEY,
    MANAGED_PROXY_CONTROL_ENV_KEYS,
    NO_PROXY_ENV_KEYS,
    PROXY_ACTIVE_ENV_KEY,
    PROXY_ATTRIBUTION_TOKEN_ENV_KEY,
    PROXY_ENV_KEYS,
    PROXY_URL_ENV_KEYS,
    WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY,
    CredentialBroker,
    CredentialMaskingHttpProxy,
    CredentialRule,
    is_managed_mitm_ca_trust_bundle_path,
)
from backend.permissions.approval_policy import (
    ApprovalPolicy,
    GranularApprovalConfig,
    policy_for_mode,
)
from backend.services import doctor_service, official_agents_service
from backend.tools.command_support import truncate_output_to_token_budget


# ---------------------------------------------------------------------------
# 1. Public credential_broker proxy/CA exports
# ---------------------------------------------------------------------------


def test_credential_broker_public_proxy_and_ca_exports_match_upstream() -> None:
    assert set(PROXY_URL_ENV_KEYS).isdisjoint(MANAGED_PROXY_CONTROL_ENV_KEYS)
    assert set(PROXY_URL_ENV_KEYS).isdisjoint(NO_PROXY_ENV_KEYS)
    assert set(PROXY_URL_ENV_KEYS) | set(MANAGED_PROXY_CONTROL_ENV_KEYS) | set(NO_PROXY_ENV_KEYS) == set(PROXY_ENV_KEYS)
    assert set(CUSTOM_CA_ENV_KEYS) == {
        "CODEX_CA_CERTIFICATE",
        "SSL_CERT_FILE",
        "REQUESTS_CA_BUNDLE",
        "CURL_CA_BUNDLE",
        "NODE_EXTRA_CA_CERTS",
        "GIT_SSL_CAINFO",
        "CARGO_HTTP_CAINFO",
        "PIP_CERT",
        "BUNDLE_SSL_CA_CERT",
        "npm_config_cafile",
        "NPM_CONFIG_CAFILE",
    }
    assert PROXY_ACTIVE_ENV_KEY in MANAGED_PROXY_CONTROL_ENV_KEYS
    assert BROKERED_CREDENTIALS_ENV_KEY in MANAGED_PROXY_CONTROL_ENV_KEYS
    assert PROXY_ATTRIBUTION_TOKEN_ENV_KEY in MANAGED_PROXY_CONTROL_ENV_KEYS


# ---------------------------------------------------------------------------
# 2. doctor_service proxy & CA diagnostics (codex-rs/network-proxy + doctor.rs)
# ---------------------------------------------------------------------------


def test_doctor_service_proxy_env_keys_match_full_managed_set() -> None:
    assert doctor_service._PROXY_ENV_KEYS == PROXY_ENV_KEYS
    for key in (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "WS_PROXY",
        "WSS_PROXY",
        "FTP_PROXY",
        "npm_config_proxy",
        "NPM_CONFIG_HTTP_PROXY",
        "YARN_HTTP_PROXY",
        "BUNDLE_HTTP_PROXY",
        "PIP_PROXY",
        "DOCKER_HTTPS_PROXY",
        PROXY_ACTIVE_ENV_KEY,
        BROKERED_CREDENTIALS_ENV_KEY,
    ):
        assert key in doctor_service._PROXY_ENV_KEYS


def test_doctor_network_proxy_clean_env_keeps_baseline_schema(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in (*PROXY_ENV_KEYS, *CUSTOM_CA_ENV_KEYS, AWS_CA_BUNDLE_ENV_KEY, "SSL_CERT_DIR", "CODEX_PROXY_ACTIVE", "MINICODE_PROXY_ACTIVE"):
        monkeypatch.delenv(key, raising=False)

    check = doctor_service._check_network_proxy()
    assert check["id"] == "network_proxy"
    assert check["status"] == "ok"
    assert check["summary"] == "Direct network configuration (no proxy env vars)"
    assert check["details"] == {"proxyEnv": {}, "caBundles": {}}


def test_doctor_network_proxy_redacts_markers_and_reports_full_ca_and_dummy_keys(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for key in (*PROXY_ENV_KEYS, *CUSTOM_CA_ENV_KEYS, AWS_CA_BUNDLE_ENV_KEY, "SSL_CERT_DIR", "CODEX_PROXY_ACTIVE", "MINICODE_PROXY_ACTIVE"):
        monkeypatch.delenv(key, raising=False)

    ca_file = tmp_path / "corp.pem"
    ca_file.write_text("PEM", encoding="utf-8")
    cert_dir = tmp_path / "certs"
    cert_dir.mkdir()
    missing_ca = tmp_path / "missing.pem"

    dummy_val = "dummy-gh-token-secret-xyz"
    monkeypatch.setenv(PROXY_ACTIVE_ENV_KEY, "1")
    monkeypatch.setenv(BROKERED_CREDENTIALS_ENV_KEY, json.dumps([["GH_TOKEN", dummy_val]]))
    monkeypatch.setenv(PROXY_ATTRIBUTION_TOKEN_ENV_KEY, "attr-secret-token")
    monkeypatch.setenv("GH_TOKEN", dummy_val)
    monkeypatch.setenv("HTTP_PROXY", "http://user:pw@proxy.internal:8080")
    monkeypatch.setenv("WS_PROXY", "http://127.0.0.1:9000")
    monkeypatch.setenv("npm_config_proxy", "http://127.0.0.1:9000")
    monkeypatch.setenv("CURL_CA_BUNDLE", str(ca_file))
    monkeypatch.setenv("GIT_SSL_CAINFO", str(missing_ca))
    monkeypatch.setenv("SSL_CERT_DIR", str(cert_dir))

    check = doctor_service._check_network_proxy()
    assert check["status"] == "warning"
    assert "GIT_SSL_CAINFO" in check["summary"]
    details = check["details"]
    proxy_env = details["proxyEnv"]
    assert proxy_env["HTTP_PROXY"] == "http://[REDACTED]@proxy.internal:8080"
    assert proxy_env["WS_PROXY"] == "http://127.0.0.1:9000"
    assert proxy_env["npm_config_proxy"] == "http://127.0.0.1:9000"
    assert proxy_env[BROKERED_CREDENTIALS_ENV_KEY] == "[REDACTED]"
    assert proxy_env[PROXY_ATTRIBUTION_TOKEN_ENV_KEY] == "[REDACTED]"
    assert dummy_val not in json.dumps(check)
    assert "attr-secret-token" not in json.dumps(check)
    assert details["managedProxyActive"] is True
    assert details["brokeredDummyEnvKeys"] == ["GH_TOKEN"]
    assert details["managedProxyVarCount"] >= 6
    assert details["caBundles"]["CURL_CA_BUNDLE"] is True
    assert details["caBundles"]["GIT_SSL_CAINFO"] is False
    assert details["caBundles"]["SSL_CERT_DIR"] is True


@pytest.mark.asyncio
async def test_doctor_and_official_agents_detect_live_managed_aws_ca_bundle(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for key in (*PROXY_ENV_KEYS, *CUSTOM_CA_ENV_KEYS, AWS_CA_BUNDLE_ENV_KEY, "SSL_CERT_DIR", "CODEX_PROXY_ACTIVE", "MINICODE_PROXY_ACTIVE"):
        monkeypatch.delenv(key, raising=False)

    broker = CredentialBroker(
        [
            CredentialRule(
                env_var="GITHUB_TOKEN",
                secret_value="ghp_real_secret_batch35_0123456789",
                allowed_hosts=("api.github.com",),
            )
        ]
    )
    proxy = CredentialMaskingHttpProxy(broker, enable_https_mitm=True)
    await proxy.start()
    try:
        ca_path = proxy.ca_cert_path
        assert ca_path and is_managed_mitm_ca_trust_bundle_path(ca_path)
        monkeypatch.setenv(AWS_CA_BUNDLE_ENV_KEY, ca_path)

        check = doctor_service._check_network_proxy()
        assert check["status"] == "ok"
        assert check["details"]["caBundles"][AWS_CA_BUNDLE_ENV_KEY] is True
        assert check["details"]["managedCaEnvKeys"] == [AWS_CA_BUNDLE_ENV_KEY]

        env = {AWS_CA_BUNDLE_ENV_KEY: ca_path, "SSL_CERT_FILE": str(tmp_path / "user-ca.pem")}
        official_agents_service._apply_official_agent_proxy_env(env)
        assert AWS_CA_BUNDLE_ENV_KEY not in env
        assert env["SSL_CERT_FILE"] == str(tmp_path / "user-ca.pem")
    finally:
        await proxy.aclose()
    assert is_managed_mitm_ca_trust_bundle_path(ca_path) is False


# ---------------------------------------------------------------------------
# 3. official_agents_service proxy stripping, forwarding, and secret blocking
# ---------------------------------------------------------------------------


def test_official_agents_blocks_all_proxy_and_control_env_names_in_secrets() -> None:
    for key in PROXY_ENV_KEYS:
        assert key.upper() in official_agents_service._BLOCKED_SECRET_ENV_NAMES
    for key in (
        AWS_CA_BUNDLE_ENV_KEY,
        WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY,
        "MINICODE_WINDOWS_SANDBOX_PROXY_PORTS",
        "CODEX_PROXY_ACTIVE",
        "MINICODE_PROXY_ACTIVE",
    ):
        assert key.upper() in official_agents_service._BLOCKED_SECRET_ENV_NAMES
    assert official_agents_service._PROXY_ENV_KEYS == PROXY_URL_ENV_KEYS
    assert PROXY_ACTIVE_ENV_KEY not in official_agents_service._PROXY_ENV_KEYS


def test_official_agents_strips_managed_proxy_env_when_active() -> None:
    env: dict[str, str] = {
        PROXY_ACTIVE_ENV_KEY: "1",
        BROKERED_CREDENTIALS_ENV_KEY: json.dumps([["GH_TOKEN", "dummy-1"], ["API_KEY", "dummy-2"]]),
        PROXY_ATTRIBUTION_TOKEN_ENV_KEY: "attr-tok",
        "GH_TOKEN": "dummy-1",
        "API_KEY": "real-override",
        "HTTP_PROXY": "http://127.0.0.1:12345",
        "HTTPS_PROXY": "http://127.0.0.1:12345",
        "WS_PROXY": "http://127.0.0.1:12345",
        "npm_config_proxy": "http://127.0.0.1:12345",
        "YARN_HTTP_PROXY": "http://127.0.0.1:12345",
        "NO_PROXY": "stale.local",
        "UNRELATED": "keep",
    }
    if sys.platform == "darwin":
        env[GIT_SSH_COMMAND_ENV_KEY] = f"{CODEX_PROXY_GIT_SSH_COMMAND_MARKER}ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:1080 %h %p'"

    official_agents_service._apply_official_agent_proxy_env(env)
    assert env["UNRELATED"] == "keep"
    assert env["API_KEY"] == "real-override"
    assert "GH_TOKEN" not in env
    for key in PROXY_ENV_KEYS:
        assert key not in env
    if sys.platform == "darwin":
        assert GIT_SSH_COMMAND_ENV_KEY not in env


@pytest.mark.parametrize("legacy_key", ["CODEX_PROXY_ACTIVE", "MINICODE_PROXY_ACTIVE"])
def test_official_agents_strips_managed_proxy_env_on_legacy_active_markers(legacy_key: str) -> None:
    env: dict[str, str] = {
        legacy_key: "1",
        "HTTP_PROXY": "http://127.0.0.1:22222",
        "ALL_PROXY": "socks5h://127.0.0.1:22223",
        "MINICODE_WINDOWS_SANDBOX_PROXY_PORTS": "22222,22223",
        "KEEP": "yes",
    }
    official_agents_service._apply_official_agent_proxy_env(env)
    assert env == {"KEEP": "yes"}


def test_official_agents_preserves_user_proxy_and_strips_leaked_markers_when_inactive() -> None:
    env: dict[str, str] = {
        BROKERED_CREDENTIALS_ENV_KEY: json.dumps([["TOKEN_X", "dummy-x"]]),
        PROXY_ATTRIBUTION_TOKEN_ENV_KEY: "attr-tok",
        "TOKEN_X": "dummy-x",
        "HTTP_PROXY": "http://corp-proxy:8080",
        "NO_PROXY": "corp.internal",
        "NPM_CONFIG_NOPROXY": "registry.internal",
        GIT_SSH_COMMAND_ENV_KEY: "ssh -i ~/.ssh/corp_key",
    }
    official_agents_service._apply_official_agent_proxy_env(env)
    assert env["HTTP_PROXY"] == "http://corp-proxy:8080"
    assert BROKERED_CREDENTIALS_ENV_KEY not in env
    assert PROXY_ATTRIBUTION_TOKEN_ENV_KEY not in env
    assert "TOKEN_X" not in env
    assert env[GIT_SSH_COMMAND_ENV_KEY] == "ssh -i ~/.ssh/corp_key"
    assert {"corp.internal", "127.0.0.1", "localhost", "::1"} <= set(env["NO_PROXY"].split(","))
    assert {"registry.internal", "127.0.0.1", "localhost", "::1"} <= set(env["NPM_CONFIG_NOPROXY"].split(","))


def test_official_agents_explicit_proxy_updates_all_url_and_no_proxy_keys() -> None:
    env: dict[str, str] = {
        "MINICODE_LLM_PROXY_URL": "http://127.0.0.1:7897",
        "HTTP_PROXY": "http://stale:9999",
        "WS_PROXY": "http://stale:9999",
        "npm_config_proxy": "http://stale:9999",
        "PIP_PROXY": "http://stale:9999",
        "DOCKER_HTTP_PROXY": "http://stale:9999",
        "NO_PROXY": "10.0.0.0/8",
    }
    official_agents_service._apply_official_agent_proxy_env(env)
    for key in PROXY_URL_ENV_KEYS:
        assert env[key] == "http://127.0.0.1:7897"
    for key in MANAGED_PROXY_CONTROL_ENV_KEYS:
        assert key not in env
    for key in NO_PROXY_ENV_KEYS:
        entries = set(env[key].split(","))
        assert {"127.0.0.1", "localhost", "::1"} <= entries
    assert "10.0.0.0/8" in set(env["NO_PROXY"].split(","))


# ---------------------------------------------------------------------------
# 4. Core harness invariants against codex-rs
# ---------------------------------------------------------------------------


def test_instruction_discovery_matches_codex_agents_md_semantics(tmp_path: Path) -> None:
    assert SHARED_INSTRUCTIONS_FILENAME == "AGENTS.md"
    assert SHARED_INSTRUCTIONS_OVERRIDE_FILENAME == "AGENTS.override.md"
    assert INSTRUCTIONS_MAX_BYTES == 32 * 1024
    assert AGENTS_MD_SEPARATOR == "\n\n--- project-doc ---\n\n"
    assert "project_doc_max_bytes" in PROJECT_DOC_BUDGET_GUIDANCE

    (tmp_path / ".git").mkdir()
    # Empty AGENTS.override.md stops fallback to AGENTS.md (agents_md.rs:260).
    override = tmp_path / "AGENTS.override.md"
    override.write_text("", encoding="utf-8")
    (tmp_path / "AGENTS.md").write_text("fallback instructions", encoding="utf-8")
    candidates = _instruction_candidates(
        tmp_path,
        project_root_markers=(".git",),
        project_doc_fallback_filenames=(),
    )
    assert [p for p, *_ in candidates] == [override]

    # Invalid fallback filenames are filtered (agents_md.rs:285-299).
    filtered = _normalize_project_doc_fallback_filenames(
        ["", ".", "..", "sub/file.md", "bad\x00.md", "AGENTS.md", "CLAUDE.md", "CLAUDE.md"]
    )
    assert filtered == ("CLAUDE.md",)


def test_compaction_user_input_budget_matches_codex_compact_rs() -> None:
    assert COMPACTION_USER_INPUT_MAX_TOKENS == 20_000
    old_msg = LLMMessage(role="user", content="a" * 800, is_user_input=True)
    recent_msg = LLMMessage(role="user", content="b" * 200, is_user_input=True)
    retained = retain_user_inputs([old_msg, recent_msg], max_tokens=100)
    assert len(retained) == 2
    assert retained[1].content == "b" * 200
    assert "tokens truncated" in retained[0].content


def test_approval_policy_matches_codex_protocol_rs() -> None:
    granular = GranularApprovalConfig.parse(
        {"sandbox_approval": False, "rules": True, "mcp_elicitations": False}
    )
    assert granular.skill_approval is False
    assert granular.request_permissions is False
    policy = ApprovalPolicy("granular", granular)
    assert policy.permits("sandbox_approval") is False
    assert policy.permits("rules") is True
    assert policy.permits("network_access") is True
    assert policy.permits("mcp_tool_call") is True
    assert policy_for_mode("bypass") == ApprovalPolicy("never")
    assert ApprovalPolicy.parse("on-failure") == ApprovalPolicy("on-request")


def test_guardian_and_command_truncation_match_codex_rs() -> None:
    text = "prefix-" + ("中" * 400) + "-suffix"
    g_out = truncate_guardian_text(text, max_tokens=40)
    assert '<truncated omitted_approx_tokens="' in g_out
    assert g_out.startswith("prefix-")
    assert g_out.endswith("-suffix")

    # Tiny budget returns the whole omission marker (guardian-context/src/truncation.rs:58-60).
    tiny = truncate_guardian_text("x" * 200, max_tokens=2)
    assert tiny.startswith('<truncated omitted_approx_tokens="')
    assert tiny.endswith('" />')

    c_out, orig_tokens, did_trunc = truncate_output_to_token_budget("a" * 400, max_output_tokens=20)
    assert did_trunc is True
    assert orig_tokens == 100
    assert c_out == ("a" * 40) + "…80 tokens truncated…" + ("a" * 40)
