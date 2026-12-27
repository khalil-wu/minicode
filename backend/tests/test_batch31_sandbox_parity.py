"""Batch 31 W2 parity & regression tests.

Covers:
1. ``backend/config_layers.py`` ``_resolve_active_permission_profile_in_config``:
   flat ``[permissions.network]`` with ``mode="limited"`` or ``mitm_hooks``
   (without a ``mitm`` table) now runs ``apply_network_toml_mitm``, aligned with
   named profiles (``codex-rs/config/src/permissions_toml.rs:588-591`` and
   ``codex-rs/network-proxy/src/config/standalone.rs:95-96``).
2. ``backend/network/credential_broker.py`` ``_read_system_ca_bundle_bytes`` and
   ``_is_current_generated_trust_bundle_path``: aligned with
   ``codex-rs/network-proxy/src/certs.rs:439-460,542-598`` so ephemeral
   ``_EphemeralProxyCA`` bundles and hash-verified ``ca-bundle-<sha256>.pem``
   bundles are never re-ingested from startup CA env vars, while stale or
   tampered bundles are rejected from self-skip.
3. ``backend/tools/command_support.py`` ``apply_optional_credential_masking``:
   verifies that explicit ``proxy_url`` and ``start_proxy=False`` never call
   proxy startup and preserve all CA env vars verbatim (aligned with
   ``codex-rs/network-proxy/src/proxy.rs:862-883``).
"""
from __future__ import annotations

import datetime
import hashlib
import os
import tempfile
from pathlib import Path
from types import SimpleNamespace

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.network.credential_broker import (
    _ACTIVE_GENERATED_TRUST_BUNDLE_PATHS,
    _CUSTOM_CA_ENV_KEYS,
    _EphemeralProxyCA,
    _GENERATED_TRUST_BUNDLE_LOCK,
    _extract_pem_cert_blocks,
    _is_current_generated_trust_bundle_path,
    _is_generated_trust_bundle_path,
    _read_system_ca_bundle_bytes,
)
from backend.network.policy import capture_thread_network_policy
from backend.tools.command_support import apply_optional_credential_masking


def _make_test_ca_pem(common_name: str) -> bytes:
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


def _clear_ca_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in (*_CUSTOM_CA_ENV_KEYS, "SSL_CERT_DIR"):
        monkeypatch.delenv(key, raising=False)


def _user_stack(config: dict) -> ConfigLayerStack:
    return ConfigLayerStack(
        layers=[
            ConfigLayer(
                source=ConfigLayerSource(kind="user", file="/dev/null"),
                config=config,
            )
        ]
    )


def _cert_ders(pem_bytes: bytes) -> set[bytes]:
    return {der for der, _norm in _extract_pem_cert_blocks(pem_bytes)}


# ---------------------------------------------------------------------------
# 1. config_layers.py flat [permissions.network] limited MITM normalization
# ---------------------------------------------------------------------------


def test_flat_permissions_network_limited_mode_sets_mitm_true():
    stack = _user_stack({"permissions": {"network": {"enabled": True, "mode": "limited"}}})
    eff = stack.effective_config()
    assert eff["permissions"]["network"]["mode"] == "limited"
    assert eff["permissions"]["network"]["mitm"] is True

    draft = capture_thread_network_policy(stack)
    assert draft.controller is not None
    assert draft.controller["mode"] == "limited"
    assert draft.controller["mitm"] is True


def test_flat_permissions_network_limited_overrides_explicit_mitm_false():
    stack = _user_stack(
        {"permissions": {"network": {"enabled": True, "mode": "limited", "mitm": False}}}
    )
    eff = stack.effective_config()
    assert eff["permissions"]["network"]["mitm"] is True


def test_flat_permissions_network_mitm_hooks_sets_mitm_true_without_mitm_table():
    stack = _user_stack(
        {
            "permissions": {
                "network": {
                    "enabled": True,
                    "mode": "full",
                    "mitm_hooks": [{"host": "api.example.com"}],
                }
            }
        }
    )
    eff = stack.effective_config()
    assert eff["permissions"]["network"]["mitm"] is True
    assert eff["permissions"]["network"]["mitm_hooks"] == [{"host": "api.example.com"}]


def test_flat_permissions_network_full_mode_preserves_explicit_mitm_and_empty_hooks():
    stack_false = _user_stack(
        {
            "permissions": {
                "network": {"enabled": True, "mode": "full", "mitm": False, "mitm_hooks": []}
            }
        }
    )
    assert stack_false.effective_config()["permissions"]["network"]["mitm"] is False

    stack_true = _user_stack(
        {
            "permissions": {
                "network": {
                    "enabled": True,
                    "mode": "full",
                    "mitm": True,
                    "mitm_hooks": [],
                    "credential_broker": True,
                }
            }
        }
    )
    assert stack_true.effective_config()["permissions"]["network"]["mitm"] is True


def test_flat_permissions_network_matches_named_profile_limited_mode():
    net_cfg = {"enabled": True, "mode": "limited"}
    flat_eff = _user_stack({"permissions": {"network": net_cfg}}).effective_config()
    named_eff = _user_stack(
        {
            "default_permissions": "corp",
            "permissions": {"corp": {"network": net_cfg}},
        }
    ).effective_config()
    assert flat_eff["permissions"]["network"]["mitm"] is True
    assert named_eff["active_permission_profile"]["network"]["mitm"] is True


def test_flat_permissions_network_mitm_table_still_compiles_hooks():
    stack = _user_stack(
        {
            "permissions": {
                "network": {
                    "enabled": True,
                    "mode": "full",
                    "mitm": {
                        "actions": {"strip": {"strip_request_headers": ["x-old"]}},
                        "hooks": {
                            "h1": {
                                "host": "api.example.com",
                                "methods": ["GET"],
                                "path_prefixes": ["/v1"],
                                "action": ["strip"],
                            }
                        },
                    },
                }
            }
        }
    )
    eff = stack.effective_config()
    net = eff["permissions"]["network"]
    assert net["mitm"] is True
    assert len(net["mitm_hooks"]) == 1
    assert net["mitm_hooks"][0]["host"] == "api.example.com"


# ---------------------------------------------------------------------------
# 2. credential_broker.py generated trust-bundle self-skip (certs.rs:542-598)
# ---------------------------------------------------------------------------


def test_ephemeral_ca_bundle_tracked_and_never_reingested(monkeypatch, tmp_path: Path):
    _clear_ca_env(monkeypatch)
    real_startup_ca = _make_test_ca_pem("Batch31 Real Startup Root")
    startup_ca_path = tmp_path / "real-startup.pem"
    startup_ca_path.write_bytes(real_startup_ca)

    ca1 = _EphemeralProxyCA()
    ca1_path = ca1.ca_bundle_path
    ca1_real = os.path.realpath(ca1_path)
    ca1_der = _cert_ders(ca1._ca_pem)
    assert len(ca1_der) == 1

    ca2: _EphemeralProxyCA | None = None
    symlink_path = tmp_path / "ca1-link.pem"
    try:
        with _GENERATED_TRUST_BUNDLE_LOCK:
            assert ca1_real in _ACTIVE_GENERATED_TRUST_BUNDLE_PATHS

        os.symlink(ca1_path, symlink_path)
        assert _is_current_generated_trust_bundle_path(ca1_path)
        assert _is_current_generated_trust_bundle_path(str(symlink_path))

        # Place ca1's generated bundle into multiple startup CA env vars,
        # including a symlink, while also supplying a legitimate startup CA.
        monkeypatch.setenv("SSL_CERT_FILE", ca1_path)
        monkeypatch.setenv("REQUESTS_CA_BUNDLE", str(symlink_path))
        monkeypatch.setenv("CODEX_CA_CERTIFICATE", ca1_path)
        monkeypatch.setenv("CURL_CA_BUNDLE", str(startup_ca_path))

        ca2 = _EphemeralProxyCA()
        ca2_bundle = Path(ca2.ca_bundle_path).read_bytes()
        ca2_bundle_ders = _cert_ders(ca2_bundle)
        # ca1's ephemeral CA cert must NOT be re-ingested into ca2's bundle.
        assert ca1_der.isdisjoint(ca2_bundle_ders)
        # ca2's own CA cert and the legitimate startup CA cert MUST be present.
        assert _cert_ders(ca2._ca_pem).issubset(ca2_bundle_ders)
        assert _cert_ders(real_startup_ca).issubset(ca2_bundle_ders)
        # Direct call to _read_system_ca_bundle_bytes() also skips ca1.
        sys_ders = _cert_ders(_read_system_ca_bundle_bytes())
        assert ca1_der.isdisjoint(sys_ders)
        assert _cert_ders(real_startup_ca).issubset(sys_ders)
    finally:
        if ca2 is not None:
            ca2.close()
        ca1.close()

    with _GENERATED_TRUST_BUNDLE_LOCK:
        assert ca1_real not in _ACTIVE_GENERATED_TRUST_BUNDLE_PATHS
    assert not os.path.exists(ca1_path)


def test_is_current_generated_trust_bundle_path_hash_and_stale_rules(tmp_path: Path):
    managed_ca_pem = _make_test_ca_pem("Batch31 Managed CA")
    managed_ca_path = tmp_path / "ca.pem"
    managed_ca_path.write_bytes(managed_ca_pem)

    # Matching SHA-256 hash filename (certs.rs:579-598, 1174-1187).
    bundle_bytes = b"# roots\n" + managed_ca_pem
    digest = hashlib.sha256(bundle_bytes).hexdigest()
    hash_bundle = tmp_path / f"ca-bundle-{digest}.pem"
    hash_bundle.write_bytes(bundle_bytes)
    assert _is_generated_trust_bundle_path(str(hash_bundle), str(tmp_path))
    assert _is_current_generated_trust_bundle_path(
        str(hash_bundle),
        managed_ca_cert_path=str(managed_ca_path),
        trust_bundle_dir=str(tmp_path),
    )

    # Uppercase hex hash filename must NOT match (certs.rs:597 uses {:x}).
    upper_bundle = tmp_path / f"ca-bundle-{digest.upper()}.pem"
    upper_bundle.write_bytes(bundle_bytes)
    assert not _is_generated_trust_bundle_path(str(upper_bundle), str(tmp_path))

    # Tampered hash-named file must NOT match _is_generated_trust_bundle_path.
    hash_bundle.write_bytes(b"tampered roots\n")
    assert not _is_generated_trust_bundle_path(str(hash_bundle), str(tmp_path))

    # Stale ca-bundle-123.pem without managed CA bytes must NOT be skipped (certs.rs:1161-1172).
    stale_bundle = tmp_path / "ca-bundle-123.pem"
    stale_bundle.write_bytes(b"stale managed bundle\n")
    assert not _is_current_generated_trust_bundle_path(
        str(stale_bundle),
        managed_ca_cert_path=str(managed_ca_path),
        trust_bundle_dir=str(tmp_path),
    )

    # Fallback: ca-bundle-*.pem in managed_ca_path parent containing managed CA bytes IS skipped.
    fallback_bundle = tmp_path / "ca-bundle-custom.pem"
    fallback_bundle.write_bytes(b"prefix\n" + managed_ca_pem + b"suffix\n")
    assert _is_current_generated_trust_bundle_path(
        str(fallback_bundle),
        managed_ca_cert_path=str(managed_ca_path),
        trust_bundle_dir=str(tmp_path / "other"),
    )

    # MiniCode ephemeral fallback: copied minicode-proxy-ca-*.pem containing managed_ca_pem.
    eph_dir = Path(tempfile.gettempdir())
    eph_copy = eph_dir / "minicode-proxy-ca-batch31-copy.pem"
    eph_stale = eph_dir / "minicode-proxy-ca-batch31-stale.pem"
    try:
        eph_copy.write_bytes(managed_ca_pem)
        eph_stale.write_bytes(_make_test_ca_pem("Batch31 Unrelated Stale CA"))
        assert _is_current_generated_trust_bundle_path(
            str(eph_copy), managed_ca_pem=managed_ca_pem
        )
        assert not _is_current_generated_trust_bundle_path(
            str(eph_stale), managed_ca_pem=managed_ca_pem
        )
    finally:
        for p in (eph_copy, eph_stale):
            if p.exists():
                p.unlink()


def test_read_system_ca_bundle_skips_managed_ca_cert_and_dedups_from_cert_dir(
    monkeypatch, tmp_path: Path
):
    _clear_ca_env(monkeypatch)
    managed_ca_pem = _make_test_ca_pem("Batch31 Self Managed CA")
    other_ca_pem = _make_test_ca_pem("Batch31 Allowed External CA")
    managed_ca_path = tmp_path / "ca.pem"
    managed_ca_path.write_bytes(managed_ca_pem)
    cert_dir = tmp_path / "certs"
    cert_dir.mkdir()
    (cert_dir / "managed.pem").write_bytes(managed_ca_pem)
    (cert_dir / "other.pem").write_bytes(other_ca_pem)

    monkeypatch.setenv("SSL_CERT_FILE", str(managed_ca_path))
    monkeypatch.setenv("SSL_CERT_DIR", str(cert_dir))

    result = _read_system_ca_bundle_bytes(
        managed_ca_pem=managed_ca_pem,
        managed_ca_cert_path=str(managed_ca_path),
        trust_bundle_dir=str(tmp_path),
    )
    ders = _cert_ders(result)
    assert _cert_ders(managed_ca_pem).isdisjoint(ders)
    assert _cert_ders(other_ca_pem).issubset(ders)


# ---------------------------------------------------------------------------
# 3. command_support.py apply_optional_credential_masking audit proof
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("start_proxy", [True, False])
def test_apply_optional_credential_masking_explicit_proxy_url_preserves_ca_env(
    monkeypatch, start_proxy: bool
):
    _clear_ca_env(monkeypatch)
    startup_ca = "/startup/corp-ca.pem"
    command_ca = "/command/custom-ca.pem"
    monkeypatch.setenv("SSL_CERT_FILE", startup_ca)
    monkeypatch.setenv("REQUESTS_CA_BUNDLE", startup_ca)

    def _forbid_proxy_start(*_args, **_kwargs):
        raise AssertionError("proxy startup must not be called with explicit proxy_url")

    monkeypatch.setattr(
        "backend.network.credential_broker.ensure_credential_masking_proxy_session_with_ca_env",
        _forbid_proxy_start,
    )
    cfg = SimpleNamespace(
        enable_network_credential_masking=True,
        sandbox=SimpleNamespace(network=SimpleNamespace(allowed_domains=("api.github.com",))),
    )
    secret = "ghp_batch31_secret_value"
    env = {
        "GITHUB_TOKEN": secret,
        "SSL_CERT_FILE": startup_ca,
        "CURL_CA_BUNDLE": command_ca,
    }
    out = apply_optional_credential_masking(
        env,
        cfg,
        proxy_url="http://127.0.0.1:43123",
        start_proxy=start_proxy,
    )
    assert out["GITHUB_TOKEN"] != secret
    assert out["GITHUB_TOKEN"].startswith("minicode_cred_")
    assert out["HTTP_PROXY"] == "http://127.0.0.1:43123"
    assert out["HTTPS_PROXY"] == "http://127.0.0.1:43123"
    assert out["SSL_CERT_FILE"] == startup_ca
    assert out["CURL_CA_BUNDLE"] == command_ca
    assert "REQUESTS_CA_BUNDLE" not in out
    assert "CODEX_CA_CERTIFICATE" not in out


def test_apply_optional_credential_masking_start_proxy_false_preserves_ca_env(monkeypatch):
    _clear_ca_env(monkeypatch)
    startup_ca = "/startup/corp-ca.pem"
    command_ca = "/command/custom-ca.pem"
    monkeypatch.setenv("SSL_CERT_FILE", startup_ca)

    def _forbid_proxy_start(*_args, **_kwargs):
        raise AssertionError("proxy startup must not be called when start_proxy=False")

    monkeypatch.setattr(
        "backend.network.credential_broker.ensure_credential_masking_proxy_session_with_ca_env",
        _forbid_proxy_start,
    )
    cfg = SimpleNamespace(
        enable_network_credential_masking=True,
        sandbox=SimpleNamespace(network=SimpleNamespace(allowed_domains=("api.github.com",))),
    )
    secret = "ghp_batch31_secret_no_proxy"
    env = {
        "GITHUB_TOKEN": secret,
        "SSL_CERT_FILE": startup_ca,
        "GIT_SSL_CAINFO": command_ca,
    }
    out = apply_optional_credential_masking(env, cfg, start_proxy=False)
    assert out["GITHUB_TOKEN"] != secret
    assert out["GITHUB_TOKEN"].startswith("minicode_cred_")
    assert "HTTP_PROXY" not in out
    assert "HTTPS_PROXY" not in out
    assert out["SSL_CERT_FILE"] == startup_ca
    assert out["GIT_SSL_CAINFO"] == command_ca
    assert "CODEX_CA_CERTIFICATE" not in out
