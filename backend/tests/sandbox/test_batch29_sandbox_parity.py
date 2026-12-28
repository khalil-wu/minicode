"""Batch 29 W2 sandbox/network parity tests.

Covers:
1. ``apply_optional_credential_masking`` passes the cached proxy's
   ``ca_startup_env_values`` into ``prepare_masked_process_env`` while keeping
   ``ensure_credential_masking_proxy_session``'s 3-tuple contract intact via
   ``ensure_credential_masking_proxy_session_with_ca_env``.
2. ``_read_system_ca_bundle_bytes`` aligns with
   ``codex-rs/network-proxy/src/certs.rs:274-294,415-496,514-534``:
   reads platform/certifi roots, all 11 ``_CUSTOM_CA_ENV_KEYS``, and
   ``SSL_CERT_DIR`` (with ``TRUSTED CERTIFICATE`` aux stripping, DER
   deduplication, and safe error handling).
3. ``apply_network_toml_mitm`` parity verification against
   ``codex-rs/config/src/permissions_toml.rs:588-591``,
   ``codex-rs/network-proxy/src/config/standalone.rs:95-96``,
   ``codex-rs/network-proxy/src/proxy.rs:1004-1010``,
   ``codex-rs/network-proxy/src/remote_config.rs:195-203``, and the real
   ``minicode-network`` binary.
"""

from __future__ import annotations

import base64
import datetime
import os
import ssl
import sys
from types import SimpleNamespace

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from backend.environments.errors import ExecutorRpcError
from backend.network.credential_broker import (
    _CUSTOM_CA_ENV_KEYS,
    _MAX_CA_FILE_BYTES,
    _PROXY_RUNTIME,
    CredentialBroker,
    CredentialRule,
    _CredentialProxyRuntime,
    _der_item_length,
    _extract_pem_cert_blocks,
    _read_system_ca_bundle_bytes,
    ensure_credential_masking_proxy_session,
    ensure_credential_masking_proxy_session_with_ca_env,
)
from backend.network.native import NativeNetworkRuntime
from backend.permissions.profiles import apply_network_toml_mitm
from backend.tools.command_support import apply_optional_credential_masking


def _make_self_signed_ca(cn: str) -> tuple[x509.Certificate, bytes]:
    now = datetime.datetime.now(datetime.timezone.utc)
    key = ec.generate_private_key(ec.SECP256R1())
    subject = issuer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)])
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
    return cert, cert.public_bytes(serialization.Encoding.PEM)


def _cert_ders(pem_bytes: bytes) -> list[bytes]:
    """Extract raw DER bytes for every PEM certificate block without triggering legacy cert warnings."""
    return [der for der, _norm_pem in _extract_pem_cert_blocks(pem_bytes)]


def _make_trusted_cert_pem(cert: x509.Certificate) -> bytes:
    """Wrap cert DER with trailing OpenSSL CERT_AUX bytes as TRUSTED CERTIFICATE."""
    cert_der = cert.public_bytes(serialization.Encoding.DER)
    # Minimal trailing ASN.1 SEQUENCE (aux trust block) after the certificate DER.
    aux_der = bytes([0x30, 0x05, 0x0C, 0x03, ord("a"), ord("u"), ord("x")])
    combined = base64.b64encode(cert_der + aux_der)
    wrapped = b"\n".join(combined[i : i + 64] for i in range(0, len(combined), 64))
    return (
        b"-----BEGIN TRUSTED CERTIFICATE-----\n"
        + wrapped
        + b"\n-----END TRUSTED CERTIFICATE-----\n"
    )


def _clear_all_ca_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in (*_CUSTOM_CA_ENV_KEYS, "SSL_CERT_DIR"):
        monkeypatch.delenv(key, raising=False)


def test_proxy_session_preserves_three_tuple_and_exposes_startup_ca_env(monkeypatch):
    _clear_all_ca_env(monkeypatch)
    runtime = _CredentialProxyRuntime()
    empty_broker = CredentialBroker(())
    try:
        assert runtime.ensure_proxy_session(empty_broker) == ("", empty_broker, "")
        assert runtime.ensure_proxy_session_with_ca_env(empty_broker) == (
            "",
            empty_broker,
            "",
            {},
        )
        assert ensure_credential_masking_proxy_session(empty_broker) == (
            "",
            empty_broker,
            "",
        )
        assert ensure_credential_masking_proxy_session_with_ca_env(empty_broker) == (
            "",
            empty_broker,
            "",
            {},
        )

        startup_ca_file = "/startup/corp-ca.pem"
        monkeypatch.setenv("SSL_CERT_FILE", startup_ca_file)
        broker = CredentialBroker(
            [CredentialRule("GITHUB_TOKEN", "ghp_secret_b29_w2", ("api.github.com",))]
        )

        url4, bound4, ca4, startup_env4 = runtime.ensure_proxy_session_with_ca_env(
            broker, policy_allowed_hosts=("api.github.com",)
        )
        assert url4.startswith("http://127.0.0.1:")
        assert bound4 is broker
        assert ca4 and os.path.isfile(ca4)
        assert startup_env4 == {"SSL_CERT_FILE": startup_ca_file}

        # Mutate process env after proxy startup; cached session must retain startup snapshot.
        monkeypatch.setenv("SSL_CERT_FILE", "/later/mutated-ca.pem")
        monkeypatch.setenv("REQUESTS_CA_BUNDLE", "/later/requests-ca.pem")

        url4_cached, bound4_cached, ca4_cached, startup_env4_cached = (
            runtime.ensure_proxy_session_with_ca_env(
                broker, policy_allowed_hosts=("api.github.com",)
            )
        )
        assert (url4_cached, bound4_cached, ca4_cached) == (url4, bound4, ca4)
        assert startup_env4_cached == {"SSL_CERT_FILE": startup_ca_file}

        # Existing 3-tuple API stays backward compatible.
        triple = runtime.ensure_proxy_session(
            broker, policy_allowed_hosts=("api.github.com",)
        )
        assert isinstance(triple, tuple) and len(triple) == 3
        assert triple == (url4, bound4, ca4)
    finally:
        runtime.shutdown()


def test_apply_optional_credential_masking_forwards_proxy_ca_startup_env(monkeypatch):
    _clear_all_ca_env(monkeypatch)
    _PROXY_RUNTIME.shutdown()
    try:
        secret = "ghp_apply_mask_b29_w2_secret"
        startup_pem = "/startup/initial-corp.pem"
        monkeypatch.setenv("GITHUB_TOKEN", secret)
        monkeypatch.setenv("SSL_CERT_FILE", startup_pem)
        cfg = SimpleNamespace(
            enable_network_credential_masking=True,
            application_network_policy=SimpleNamespace(allowed_hosts=("api.github.com",)),
            config_layer_stack=None,
            network_credential_rules=None,
        )

        # First call starts the cached proxy and captures startup SSL_CERT_FILE.
        res1 = apply_optional_credential_masking(
            {"GITHUB_TOKEN": secret, "SSL_CERT_FILE": startup_pem},
            cfg,
        )
        ca_bundle = res1["SSL_CERT_FILE"]
        assert ca_bundle and os.path.isfile(ca_bundle)
        assert res1["GITHUB_TOKEN"] != secret
        assert res1["GITHUB_TOKEN"].startswith("minicode_cred_")
        assert res1["REQUESTS_CA_BUNDLE"] == ca_bundle

        # Mutate os.environ after proxy startup; command_support must use the
        # proxy's cached startup_env_values, NOT the mutated os.environ.
        mutated_pem = "/command-scoped/later-override.pem"
        monkeypatch.setenv("SSL_CERT_FILE", mutated_pem)
        monkeypatch.setenv("CURL_CA_BUNDLE", "/later/curl-override.pem")

        res2 = apply_optional_credential_masking(
            {
                "GITHUB_TOKEN": secret,
                "SSL_CERT_FILE": startup_pem,
                "CURL_CA_BUNDLE": "/later/curl-override.pem",
            },
            cfg,
        )
        # Matches startup snapshot -> replaced with managed bundle.
        assert res2["SSL_CERT_FILE"] == ca_bundle
        # Differs from startup snapshot (empty at startup) -> preserved as override.
        assert res2["CURL_CA_BUNDLE"] == "/later/curl-override.pem"
        assert res2["HTTP_PROXY"] == res1["HTTP_PROXY"]
        assert res2["GITHUB_TOKEN"] == res1["GITHUB_TOKEN"]

        # Distinct command-scoped SSL_CERT_FILE override must also be preserved.
        res3 = apply_optional_credential_masking(
            {"GITHUB_TOKEN": secret, "SSL_CERT_FILE": mutated_pem},
            cfg,
        )
        assert res3["SSL_CERT_FILE"] == mutated_pem
    finally:
        _PROXY_RUNTIME.shutdown()


def test_apply_optional_credential_masking_empty_startup_ca_env_not_overwritten_by_later_env(
    monkeypatch,
):
    _clear_all_ca_env(monkeypatch)
    _PROXY_RUNTIME.shutdown()
    try:
        secret = "ghp_empty_startup_ca_b29"
        monkeypatch.setenv("GITHUB_TOKEN", secret)
        cfg = SimpleNamespace(
            enable_network_credential_masking=True,
            application_network_policy=SimpleNamespace(allowed_hosts=("api.github.com",)),
            config_layer_stack=None,
            network_credential_rules=None,
        )
        res1 = apply_optional_credential_masking({"GITHUB_TOKEN": secret}, cfg)
        ca_bundle = res1["SSL_CERT_FILE"]
        assert ca_bundle and os.path.isfile(ca_bundle)

        # After proxy startup with NO CA env vars, set SSL_CERT_FILE in os.environ.
        later_override = "/command/custom-ca.pem"
        monkeypatch.setenv("SSL_CERT_FILE", later_override)
        res2 = apply_optional_credential_masking(
            {"GITHUB_TOKEN": secret, "SSL_CERT_FILE": later_override},
            cfg,
        )
        # Because startup_env_values was explicitly {} (not None), later_override is preserved.
        assert res2["SSL_CERT_FILE"] == later_override
        assert res2["CURL_CA_BUNDLE"] == ca_bundle
    finally:
        _PROXY_RUNTIME.shutdown()


def test_read_system_ca_bundle_reads_all_custom_keys_ssl_cert_dir_and_deduplicates(
    monkeypatch, tmp_path
):
    _clear_all_ca_env(monkeypatch)

    # Set a distinct cert for every single one of the 11 _CUSTOM_CA_ENV_KEYS.
    expected_ders: set[bytes] = set()
    first_cert_pem = b""
    for idx, key in enumerate(_CUSTOM_CA_ENV_KEYS):
        cn = f"b29-ca-key-{idx}-{key}"
        cert, pem = _make_self_signed_ca(cn)
        expected_ders.add(cert.public_bytes(serialization.Encoding.DER))
        cert_file = tmp_path / f"ca-{idx}.pem"
        cert_file.write_bytes(pem)
        monkeypatch.setenv(key, str(cert_file))
        if idx == 0:
            first_cert_pem = pem

    # Add two SSL_CERT_DIR entries (plus a duplicate directory entry and a missing dir).
    dir1 = tmp_path / "ssl_dir_1"
    dir2 = tmp_path / "ssl_dir_2"
    dir1.mkdir()
    dir2.mkdir()
    dir_cert_1, dir_pem_1 = _make_self_signed_ca("b29-ssl-dir-cert-1")
    dir_cert_2, dir_pem_2 = _make_self_signed_ca("b29-ssl-dir-cert-2")
    expected_ders.update(
        {
            dir_cert_1.public_bytes(serialization.Encoding.DER),
            dir_cert_2.public_bytes(serialization.Encoding.DER),
        }
    )

    (dir1 / "01-dir1.pem").write_bytes(dir_pem_1)
    # Symlink to already-referenced ca-0.pem (must deduplicate).
    (dir1 / "02-dup-link.pem").symlink_to(tmp_path / "ca-0.pem")
    # Same cert content with CRLF and non-64-column wrapping (must deduplicate by DER).
    raw_b64 = b"".join(first_cert_pem.splitlines()[1:-1])
    reformatted = (
        b"-----BEGIN CERTIFICATE-----\r\n"
        + raw_b64
        + b"\r\n-----END CERTIFICATE-----\r\n"
    )
    (dir1 / "03-dup-reformatted.pem").write_bytes(reformatted)
    # Broken symlink, subdir, empty file, binary garbage, corrupt base64.
    (dir1 / "04-broken.pem").symlink_to(tmp_path / "does-not-exist.pem")
    (dir1 / "05-subdir").mkdir()
    (dir1 / "06-empty.pem").write_bytes(b"")
    (dir1 / "07-binary.pem").write_bytes(b"\x00\x01\xffnot-a-cert")
    (dir1 / "08-corrupt-b64.pem").write_bytes(
        b"-----BEGIN CERTIFICATE-----\n!!!not-base64!!!\n-----END CERTIFICATE-----\n"
    )

    # TRUSTED CERTIFICATE with trailing OpenSSL aux DER bytes in dir2.
    trusted_cert, trusted_pem = _make_self_signed_ca("b29-trusted-aux-cert")
    expected_ders.add(trusted_cert.public_bytes(serialization.Encoding.DER))
    (dir2 / "01-trusted.pem").write_bytes(_make_trusted_cert_pem(trusted_cert))
    (dir2 / "02-dir2.pem").write_bytes(dir_pem_2)
    # Duplicate of dir1's cert inside dir2 (must deduplicate).
    (dir2 / "03-dup-dir1.pem").write_bytes(dir_pem_1)
    # Same trusted cert also appearing as standard cert (must deduplicate by DER).
    (dir2 / "04-dup-trusted.pem").write_bytes(trusted_pem)

    # Also verify oversized file (> _MAX_CA_FILE_BYTES) is skipped safely.
    oversized = dir2 / "05-oversized.pem"
    oversized.write_bytes(b"x" * (_MAX_CA_FILE_BYTES + 16))

    missing_dir = tmp_path / "missing-ssl-dir"
    monkeypatch.setenv(
        "SSL_CERT_DIR",
        os.pathsep.join([str(dir1), str(dir2), str(dir1), str(missing_dir), ""]),
    )

    bundle = _read_system_ca_bundle_bytes()
    assert bundle
    ders = _cert_ders(bundle)
    # Every custom CA env key cert + SSL_CERT_DIR cert + TRUSTED cert is present.
    assert expected_ders.issubset(set(ders))
    # Zero duplicate certificates anywhere in the entire bundle (including platform roots).
    assert len(ders) == len(set(ders))
    # Platform/certifi roots must NOT be dropped when SSL_CERT_FILE is set.
    assert len(ders) > len(expected_ders)
    # Resulting bundle must load cleanly into OpenSSL / Python ssl.
    ctx = ssl.create_default_context()
    ctx.load_verify_locations(cadata=bundle.decode("ascii"))


def test_read_system_ca_bundle_handles_unreadable_or_directory_env_values(
    monkeypatch, tmp_path
):
    _clear_all_ca_env(monkeypatch)
    dir_as_file = tmp_path / "a-dir"
    dir_as_file.mkdir()
    missing_file = tmp_path / "missing.pem"
    monkeypatch.setenv("SSL_CERT_FILE", str(dir_as_file))
    monkeypatch.setenv("REQUESTS_CA_BUNDLE", str(missing_file))
    monkeypatch.setenv("CURL_CA_BUNDLE", str(missing_file))
    monkeypatch.setenv("SSL_CERT_DIR", str(missing_file))

    bundle = _read_system_ca_bundle_bytes()
    # Falls back cleanly to platform/certifi roots without crashing.
    assert b"-----BEGIN CERTIFICATE-----" in bundle
    ctx = ssl.create_default_context()
    ctx.load_verify_locations(cadata=bundle.decode("ascii"))


def test_der_item_length_and_trusted_cert_extraction():
    cert, pem = _make_self_signed_ca("b29-der-test")
    der = cert.public_bytes(serialization.Encoding.DER)
    assert _der_item_length(der) == len(der)
    assert _der_item_length(der + b"\x30\x02\xaa\xbb") == len(der)
    assert _der_item_length(b"") is None
    assert _der_item_length(b"\x30") is None
    assert _der_item_length(b"\x30\x80") is None  # indefinite length rejected
    assert _der_item_length(b"\x30\x10\x01\x02") is None  # truncated

    trusted_blocks = _extract_pem_cert_blocks(_make_trusted_cert_pem(cert))
    plain_blocks = _extract_pem_cert_blocks(pem)
    assert len(trusted_blocks) == 1
    assert len(plain_blocks) == 1
    assert trusted_blocks[0][0] == plain_blocks[0][0] == der
    assert trusted_blocks[0][1] == plain_blocks[0][1]


def test_apply_network_toml_mitm_matches_upstream_permissions_toml():
    # Exact upstream rule in codex-rs/config/src/permissions_toml.rs:588-591
    # and codex-rs/network-proxy/src/config/standalone.rs:95-96:
    # config.mitm = config.mode == NetworkMode::Limited || !config.mitm_hooks.is_empty();
    limited_empty = apply_network_toml_mitm(
        {"enabled": True, "mode": "limited", "mitm_hooks": []}
    )
    assert limited_empty["mitm"] is True
    assert limited_empty["mitm_hooks"] == []

    full_empty = apply_network_toml_mitm(
        {"enabled": True, "mode": "full", "mitm_hooks": []}
    )
    assert full_empty["mitm"] is False

    limited_mitm_table = apply_network_toml_mitm(
        {"enabled": True, "mode": "limited", "mitm": {}}
    )
    assert limited_mitm_table["mitm"] is True
    assert limited_mitm_table["mitm_hooks"] == []

    full_mitm_table = apply_network_toml_mitm(
        {"enabled": True, "mode": "full", "mitm": {}}
    )
    assert full_mitm_table["mitm"] is False
    assert full_mitm_table["mitm_hooks"] == []

    full_with_hook = apply_network_toml_mitm(
        {
            "enabled": True,
            "mode": "full",
            "mitm": {
                "hooks": {
                    "inject_api": {
                        "host": "api.example.com",
                        "methods": ["GET"],
                        "path_prefixes": ["/"],
                        "action": ["strip"],
                    }
                },
                "actions": {
                    "strip": {"strip_request_headers": ["x-debug"]},
                },
            },
        }
    )
    assert full_with_hook["mitm"] is True
    assert len(full_with_hook["mitm_hooks"]) == 1


def test_minicode_network_remote_config_and_credential_broker_mitm_contract():
    native = NativeNetworkRuntime()
    if not native.is_available():
        pytest.skip("minicode-network binary unavailable")

    base_input = {
        "requirements": None,
        "environmentPolicy": None,
        "permissionProfile": {
            "type": "managed",
            "file_system": {"type": "restricted", "entries": []},
            "network": "restricted",
        },
        "platformOs": "macos" if sys.platform == "darwin" else sys.platform,
        "windowsSandbox": "elevated",
        "execPolicySources": [],
    }

    # remote_config.rs:195-203 rejects enabled=True && mitm=True when credential_broker=False.
    with pytest.raises(
        ExecutorRpcError,
        match="remote exec-server network proxy does not support MITM",
    ):
        native.inspect_sync(
            {
                **base_input,
                "controller": apply_network_toml_mitm(
                    {"enabled": True, "mode": "limited", "mitm_hooks": []}
                ),
            }
        )

    # proxy.rs:1004-1010 clears mitm=False when credential_broker=True && mitm_hooks=[] && mitm_ca=None.
    broker_ok = native.inspect_sync(
        {
            **base_input,
            "controller": apply_network_toml_mitm(
                {
                    "enabled": True,
                    "mode": "limited",
                    "mitm_hooks": [],
                    "credential_broker": True,
                }
            ),
        }
    )
    assert broker_ok["enabled"] is True

    # state.rs:84 requires mitm=True when credential_broker=True;
    # proves apply_network_toml_mitm MUST keep mitm=True for mode="limited".
    with pytest.raises(
        ExecutorRpcError,
        match="network.credential_broker requires network.mitm = true",
    ):
        native.inspect_sync(
            {
                **base_input,
                "controller": {
                    "enabled": True,
                    "mode": "limited",
                    "mitm": False,
                    "mitm_hooks": [],
                    "credential_broker": True,
                },
            }
        )

    # remote_config.rs:198 allows mitm=True when enabled=False.
    disabled_ok = native.inspect_sync(
        {
            **base_input,
            "controller": apply_network_toml_mitm(
                {"enabled": False, "mode": "limited", "mitm_hooks": []}
            ),
        }
    )
    assert disabled_ok["enabled"] is False
