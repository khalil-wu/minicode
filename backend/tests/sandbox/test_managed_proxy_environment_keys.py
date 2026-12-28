"""Batch 33 W2 parity & regression tests.

Covers:
1. ``backend/network/credential_broker.py`` managed proxy env constants &
   ``is_managed_proxy_env_var`` / ``strip_managed_proxy_env`` aligned with
   ``codex-rs/network-proxy/src/proxy.rs:627-705``,
   ``codex-rs/network-proxy/src/aws_sigv4.rs:236,269``,
   ``codex-rs/network-proxy/src/certs.rs:605-611``, and
   ``codex-rs/network-proxy/src/credential_broker/environment.rs:275-284``.
2. ``AWS_CA_BUNDLE`` managed trust bundle handling:
   - recognized and stripped when pointing at a hash-verified
     ``CODEX_HOME/proxy(/external)/ca-bundle-<sha256>.pem`` bundle or an active
     in-process ``_EphemeralProxyCA`` bundle (including symlinks),
   - preserved when pointing at a user CA file, tampered/stale bundle, empty
     value, or closed ephemeral bundle,
   - intentionally excluded from ``_CUSTOM_CA_ENV_KEYS`` so
     ``prepare_masked_process_env`` matches ``proxy.rs:862-883`` and
     ``mitm_forwarding_tests.rs:236``.
3. ``marked_credential_dummy_env_keys`` untrusted JSON parsing, user-replaced
   value preservation, and POSIX vs Windows key-matching semantics.
4. End-to-end ``CredentialMaskingHttpProxy`` lifecycle check with
   ``AWS_CA_BUNDLE`` and zero ``ResourceWarning``.
"""
from __future__ import annotations

import asyncio
import datetime
import gc
import hashlib
import json
import os
import sys
import warnings
from pathlib import Path

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from backend.network.credential_broker import (
    ALLOW_LOCAL_BINDING_ENV_KEY,
    AWS_CA_BUNDLE_ENV_KEY,
    BROKERED_CREDENTIALS_ENV_KEY,
    CODEX_PROXY_GIT_SSH_COMMAND_MARKER,
    CREDENTIAL_BROKER_ACTIVE_ENV_KEY,
    CredentialBroker,
    CredentialMaskingHttpProxy,
    CredentialRule,
    ELECTRON_GET_USE_PROXY_ENV_KEY,
    GIT_SSH_COMMAND_ENV_KEY,
    NODE_USE_ENV_PROXY_ENV_KEY,
    PROXY_ACTIVE_ENV_KEY,
    PROXY_ATTRIBUTION_TOKEN_ENV_KEY,
    PROXY_ENV_KEYS,
    WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY,
    _CUSTOM_CA_ENV_KEYS,
    _EphemeralProxyCA,
    is_managed_mitm_ca_trust_bundle_path,
    is_managed_proxy_env_var,
    marked_credential_dummy_env_keys,
    prepare_masked_process_env,
    strip_managed_proxy_env,
)


def _make_ca_pem(common_name: str) -> bytes:
    now = datetime.datetime.now(datetime.timezone.utc)
    key = ec.generate_private_key(ec.SECP256R1())
    subject = issuer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name)])
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .sign(key, hashes.SHA256())
    )
    return cert.public_bytes(serialization.Encoding.PEM)


def _write_hash_bundle(directory: Path, payload: bytes) -> tuple[Path, str]:
    directory.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(payload).hexdigest()
    path = directory / f"ca-bundle-{digest}.pem"
    path.write_bytes(payload)
    return path, digest


# ---------------------------------------------------------------------------
# 1. PROXY_ENV_KEYS & AWS_CA_BUNDLE constant parity
# ---------------------------------------------------------------------------


def test_proxy_env_keys_match_upstream_set():
    expected = {
        "CODEX_NETWORK_PROXY_ACTIVE",
        "CODEX_NETWORK_PROXY_CREDENTIAL_BROKER_ACTIVE",
        "CODEX_NETWORK_PROXY_BROKERED_CREDENTIALS",
        "CODEX_NETWORK_ALLOW_LOCAL_BINDING",
        "CODEX_NETWORK_PROXY_ATTRIBUTION",
        "ELECTRON_GET_USE_PROXY",
        "NODE_USE_ENV_PROXY",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "http_proxy",
        "https_proxy",
        "YARN_HTTP_PROXY",
        "YARN_HTTPS_PROXY",
        "npm_config_http_proxy",
        "npm_config_https_proxy",
        "npm_config_proxy",
        "NPM_CONFIG_HTTP_PROXY",
        "NPM_CONFIG_HTTPS_PROXY",
        "NPM_CONFIG_PROXY",
        "BUNDLE_HTTP_PROXY",
        "BUNDLE_HTTPS_PROXY",
        "PIP_PROXY",
        "DOCKER_HTTP_PROXY",
        "DOCKER_HTTPS_PROXY",
        "WS_PROXY",
        "WSS_PROXY",
        "ws_proxy",
        "wss_proxy",
        "NO_PROXY",
        "no_proxy",
        "npm_config_noproxy",
        "NPM_CONFIG_NOPROXY",
        "YARN_NO_PROXY",
        "BUNDLE_NO_PROXY",
        "ALL_PROXY",
        "all_proxy",
        "FTP_PROXY",
        "ftp_proxy",
    }
    if sys.platform == "win32":
        expected.add(WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY)
    assert set(PROXY_ENV_KEYS) == expected
    assert len(PROXY_ENV_KEYS) == len(expected)
    assert AWS_CA_BUNDLE_ENV_KEY == "AWS_CA_BUNDLE"
    # Upstream CUSTOM_CA_ENV_KEYS (certs.rs:274-286) does not include AWS_CA_BUNDLE.
    assert AWS_CA_BUNDLE_ENV_KEY not in _CUSTOM_CA_ENV_KEYS


# ---------------------------------------------------------------------------
# 2. is_managed_proxy_env_var (proxy.rs:682-697, certs.rs:605-611)
# ---------------------------------------------------------------------------


def test_is_managed_proxy_env_var_keys_and_case_sensitivity():
    for key in PROXY_ENV_KEYS:
        assert is_managed_proxy_env_var(key, "") is True
        assert is_managed_proxy_env_var(key, "http://127.0.0.1:3128") is True

    # Upstream uses exact key matching (PROXY_ENV_KEYS.contains(&key)).
    assert is_managed_proxy_env_var("Http_Proxy", "http://127.0.0.1:3128") is False
    assert is_managed_proxy_env_var("aws_ca_bundle", "/tmp/ca.pem") is False
    assert is_managed_proxy_env_var("git_ssh_command", CODEX_PROXY_GIT_SSH_COMMAND_MARKER + "ssh") is False
    assert is_managed_proxy_env_var("PATH", "/usr/bin") is False
    assert is_managed_proxy_env_var("USER_CUSTOM_PROXY", "http://proxy.corp:8080") is False


def test_is_managed_proxy_env_var_aws_and_custom_ca_bundles(monkeypatch, tmp_path: Path):
    codex_home = tmp_path / "codex-home"
    proxy_dir = codex_home / "proxy"
    external_dir = proxy_dir / "external"
    monkeypatch.setenv("CODEX_HOME", str(codex_home))

    ca_pem = _make_ca_pem("Batch33 Managed CA")
    proxy_bundle, digest = _write_hash_bundle(proxy_dir, ca_pem)
    ext_bundle, _ = _write_hash_bundle(external_dir, b"# ext\n" + ca_pem)

    user_ca = tmp_path / "user-ca.pem"
    user_ca.write_bytes(ca_pem)
    tampered_bundle = proxy_dir / f"ca-bundle-{hashlib.sha256(b'other').hexdigest()}.pem"
    tampered_bundle.write_bytes(b"tampered")
    stale_bundle = proxy_dir / "ca-bundle-stale.pem"
    stale_bundle.write_bytes(ca_pem)
    upper_bundle = proxy_dir / f"ca-bundle-{digest.upper()}.pem"
    upper_bundle.write_bytes(ca_pem)
    other_dir = codex_home / "other"
    other_dir_bundle, _ = _write_hash_bundle(other_dir, ca_pem)

    for key in (AWS_CA_BUNDLE_ENV_KEY, *_CUSTOM_CA_ENV_KEYS):
        assert is_managed_proxy_env_var(key, str(proxy_bundle)) is True, key
        assert is_managed_proxy_env_var(key, str(ext_bundle)) is True, key
        assert is_managed_proxy_env_var(key, str(user_ca)) is False, key
        assert is_managed_proxy_env_var(key, str(tampered_bundle)) is False, key
        assert is_managed_proxy_env_var(key, str(stale_bundle)) is False, key
        assert is_managed_proxy_env_var(key, str(upper_bundle)) is False, key
        assert is_managed_proxy_env_var(key, str(other_dir_bundle)) is False, key
        assert is_managed_proxy_env_var(key, "") is False, key

    # Ephemeral _EphemeralProxyCA bundle (and symlink) is recognized while active.
    ca = _EphemeralProxyCA()
    eph_path = ca.ca_bundle_path
    eph_link = tmp_path / "aws-eph-link.pem"
    os.symlink(eph_path, eph_link)
    try:
        assert is_managed_mitm_ca_trust_bundle_path(eph_path) is True
        assert is_managed_proxy_env_var(AWS_CA_BUNDLE_ENV_KEY, eph_path) is True
        assert is_managed_proxy_env_var(AWS_CA_BUNDLE_ENV_KEY, str(eph_link)) is True
    finally:
        ca.close()
    assert is_managed_proxy_env_var(AWS_CA_BUNDLE_ENV_KEY, eph_path) is False
    assert is_managed_proxy_env_var(AWS_CA_BUNDLE_ENV_KEY, str(eph_link)) is False


def test_is_managed_proxy_env_var_git_ssh_command_platform_gate(monkeypatch):
    marked_cmd = f"{CODEX_PROXY_GIT_SSH_COMMAND_MARKER}ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:8081 %h %p'"
    no_space_cmd = CODEX_PROXY_GIT_SSH_COMMAND_MARKER.rstrip(" ")
    custom_cmd = "ssh -o BatchMode=yes"

    monkeypatch.setattr(sys, "platform", "darwin")
    assert is_managed_proxy_env_var(GIT_SSH_COMMAND_ENV_KEY, marked_cmd) is True
    assert is_managed_proxy_env_var(GIT_SSH_COMMAND_ENV_KEY, no_space_cmd) is False
    assert is_managed_proxy_env_var(GIT_SSH_COMMAND_ENV_KEY, custom_cmd) is False

    for other_platform in ("linux", "win32"):
        monkeypatch.setattr(sys, "platform", other_platform)
        assert is_managed_proxy_env_var(GIT_SSH_COMMAND_ENV_KEY, marked_cmd) is False


# ---------------------------------------------------------------------------
# 3. marked_credential_dummy_env_keys (credential_broker/environment.rs:275-284)
# ---------------------------------------------------------------------------


def test_marked_credential_dummy_env_keys_matching_and_untrusted_json(monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    marker = json.dumps(
        [
            ["GITHUB_TOKEN", "dummy-gh"],
            ["OPENAI_API_KEY", "dummy-oai"],
            ["MISSING_KEY", "dummy-missing"],
        ]
    )
    env = {
        BROKERED_CREDENTIALS_ENV_KEY: marker,
        "GITHUB_TOKEN": "dummy-gh",
        "OPENAI_API_KEY": "user-replaced-key",
        "openai_api_key": "dummy-oai",
    }
    # On POSIX key matching is exact, so lowercase openai_api_key does not match.
    assert marked_credential_dummy_env_keys(env) == ["GITHUB_TOKEN"]

    # On Windows key matching is case-insensitive and returns the actual key present in env.
    monkeypatch.setattr(sys, "platform", "win32")
    assert marked_credential_dummy_env_keys(
        {
            BROKERED_CREDENTIALS_ENV_KEY.lower(): marker,
            "github_token": "dummy-gh",
            "OPENAI_API_KEY": "user-replaced-key",
        }
    ) == ["github_token"]

    # Malformed marker payloads are treated as untrusted and ignored safely.
    monkeypatch.setattr(sys, "platform", "darwin")
    for bad_marker in (
        "",
        "not-json",
        "{}",
        json.dumps({"GITHUB_TOKEN": "dummy-gh"}),
        json.dumps([["GITHUB_TOKEN", "dummy-gh"], ["ONLY_ONE"]]),
        json.dumps([["GITHUB_TOKEN", "dummy-gh"], ["A", "B", "C"]]),
        json.dumps([["GITHUB_TOKEN", 123]]),
    ):
        assert marked_credential_dummy_env_keys(
            {
                BROKERED_CREDENTIALS_ENV_KEY: bad_marker,
                "GITHUB_TOKEN": "dummy-gh",
            }
        ) == []


# ---------------------------------------------------------------------------
# 4. strip_managed_proxy_env (proxy.rs:699-705)
# ---------------------------------------------------------------------------


def test_strip_managed_proxy_env_in_place_and_selective_retention(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(sys, "platform", "darwin")
    codex_home = tmp_path / "codex-home"
    proxy_dir = codex_home / "proxy"
    ext_dir = proxy_dir / "external"
    monkeypatch.setenv("CODEX_HOME", str(codex_home))

    ca_pem = _make_ca_pem("Batch33 Strip CA")
    managed_bundle, _ = _write_hash_bundle(proxy_dir, ca_pem)
    managed_ext_bundle, _ = _write_hash_bundle(ext_dir, b"# ext\n" + ca_pem)
    user_ca = tmp_path / "custom-user-ca.pem"
    user_ca.write_bytes(ca_pem)
    marked_ssh = f"{CODEX_PROXY_GIT_SSH_COMMAND_MARKER}ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:8081 %h %p'"

    env = {
        PROXY_ACTIVE_ENV_KEY: "1",
        CREDENTIAL_BROKER_ACTIVE_ENV_KEY: "1",
        BROKERED_CREDENTIALS_ENV_KEY: json.dumps(
            [
                ["STRIPE_API_KEY", "dummy-stripe"],
                ["USER_REPLACED_KEY", "dummy-old"],
            ]
        ),
        ALLOW_LOCAL_BINDING_ENV_KEY: "0",
        PROXY_ATTRIBUTION_TOKEN_ENV_KEY: "tok-123",
        ELECTRON_GET_USE_PROXY_ENV_KEY: "true",
        NODE_USE_ENV_PROXY_ENV_KEY: "1",
        "HTTP_PROXY": "http://127.0.0.1:3128",
        "https_proxy": "http://127.0.0.1:3128",
        "ALL_PROXY": "socks5h://127.0.0.1:8081",
        "NO_PROXY": "localhost",
        "STRIPE_API_KEY": "dummy-stripe",
        "USER_REPLACED_KEY": "real-user-secret",
        AWS_CA_BUNDLE_ENV_KEY: str(managed_bundle),
        "SSL_CERT_FILE": str(managed_ext_bundle),
        "REQUESTS_CA_BUNDLE": str(user_ca),
        GIT_SSH_COMMAND_ENV_KEY: marked_ssh,
        "KEEP_VAR": "keep-value",
    }

    result = strip_managed_proxy_env(env)
    assert result is None
    assert env == {
        "USER_REPLACED_KEY": "real-user-secret",
        "REQUESTS_CA_BUNDLE": str(user_ca),
        "KEEP_VAR": "keep-value",
    }

    # User-supplied AWS_CA_BUNDLE and custom GIT_SSH_COMMAND must be preserved.
    env_user = {
        AWS_CA_BUNDLE_ENV_KEY: str(user_ca),
        GIT_SSH_COMMAND_ENV_KEY: "ssh -o BatchMode=yes",
        BROKERED_CREDENTIALS_ENV_KEY: "corrupt-json",
        "STRIPE_API_KEY": "user-stripe",
    }
    strip_managed_proxy_env(env_user)
    assert env_user == {
        AWS_CA_BUNDLE_ENV_KEY: str(user_ca),
        GIT_SSH_COMMAND_ENV_KEY: "ssh -o BatchMode=yes",
        "STRIPE_API_KEY": "user-stripe",
    }


def test_strip_managed_proxy_env_preserves_marked_git_ssh_on_non_macos(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    marked_ssh = f"{CODEX_PROXY_GIT_SSH_COMMAND_MARKER}ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:8081 %h %p'"
    env = {
        "HTTP_PROXY": "http://127.0.0.1:3128",
        GIT_SSH_COMMAND_ENV_KEY: marked_ssh,
    }
    strip_managed_proxy_env(env)
    assert env == {GIT_SSH_COMMAND_ENV_KEY: marked_ssh}


# ---------------------------------------------------------------------------
# 5. Live CredentialMaskingHttpProxy AWS_CA_BUNDLE lifecycle & prepare_masked_process_env
# ---------------------------------------------------------------------------


def test_live_proxy_aws_ca_bundle_lifecycle_and_prepare_env(tmp_path: Path):
    user_ca = tmp_path / "user-aws-ca.pem"
    user_ca.write_bytes(_make_ca_pem("Batch33 User AWS CA"))

    broker = CredentialBroker(
        [CredentialRule("GITHUB_TOKEN", "ghp_batch33_secret", ("api.github.com",))]
    )

    async def _run() -> None:
        proxy = CredentialMaskingHttpProxy(broker, enable_https_mitm=True)
        proxy_url = await proxy.start()
        ca_path = proxy.ca_cert_path
        try:
            assert ca_path and os.path.isfile(ca_path)
            assert is_managed_proxy_env_var(AWS_CA_BUNDLE_ENV_KEY, ca_path) is True

            # prepare_masked_process_env sets CUSTOM_CA_ENV_KEYS but does not synthesize AWS_CA_BUNDLE.
            prepared_no_aws = prepare_masked_process_env(
                {"GITHUB_TOKEN": "ghp_batch33_secret"},
                broker=broker,
                proxy_url=proxy_url,
                ca_cert_path=ca_path,
                ca_startup_env_values={},
            )
            assert AWS_CA_BUNDLE_ENV_KEY not in prepared_no_aws
            assert prepared_no_aws["SSL_CERT_FILE"] == ca_path

            # Existing user AWS_CA_BUNDLE is preserved both by prepare_masked_process_env
            # and by strip_managed_proxy_env.
            prepared_user_aws = prepare_masked_process_env(
                {
                    "GITHUB_TOKEN": "ghp_batch33_secret",
                    AWS_CA_BUNDLE_ENV_KEY: str(user_ca),
                },
                broker=broker,
                proxy_url=proxy_url,
                ca_cert_path=ca_path,
                ca_startup_env_values={},
            )
            assert prepared_user_aws[AWS_CA_BUNDLE_ENV_KEY] == str(user_ca)
            strip_managed_proxy_env(prepared_user_aws)
            # Without BROKERED_CREDENTIALS_ENV_KEY, strip_managed_proxy_env only
            # removes managed proxy/CA vars and preserves unmarked keys.
            assert prepared_user_aws == {
                "GITHUB_TOKEN": prepared_user_aws["GITHUB_TOKEN"],
                AWS_CA_BUNDLE_ENV_KEY: str(user_ca),
            }
            assert prepared_user_aws["GITHUB_TOKEN"].startswith("minicode_cred_")

            # Managed AWS_CA_BUNDLE (pointing at active proxy bundle) and a
            # marked dummy credential are both stripped together.
            managed_aws_env = {
                **prepared_no_aws,
                AWS_CA_BUNDLE_ENV_KEY: ca_path,
                BROKERED_CREDENTIALS_ENV_KEY: json.dumps(
                    [["GITHUB_TOKEN", prepared_no_aws["GITHUB_TOKEN"]]]
                ),
                "KEEP_ME": "1",
            }
            strip_managed_proxy_env(managed_aws_env)
            assert managed_aws_env == {"KEEP_ME": "1"}
        finally:
            await proxy.aclose()
        assert is_managed_proxy_env_var(AWS_CA_BUNDLE_ENV_KEY, ca_path) is False

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", ResourceWarning)
        asyncio.run(_run())
        gc.collect()
    resource_warnings = [w for w in caught if issubclass(w.category, ResourceWarning)]
    assert not resource_warnings, [str(w.message) for w in resource_warnings]
