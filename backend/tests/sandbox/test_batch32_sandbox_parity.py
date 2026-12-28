"""Batch 32 W2 parity & regression tests.

Covers:
1. ``backend/network/credential_broker.py`` ``is_managed_mitm_ca_trust_bundle_path``:
   aligned with ``codex-rs/network-proxy/src/certs.rs:605-611`` (and active
   in-process ephemeral proxy CA bundle tracking).
2. ``backend/network/credential_broker.py`` ``_build_upstream_tls_ssl_context``:
   aligned with ``codex-rs/network-proxy/src/certs.rs:354-391``
   (``upstream_tls_root_store_for_cert_path``) so MITM upstream TLS connections
   trust platform + custom startup CAs from all ``_CUSTOM_CA_ENV_KEYS`` and
   ``SSL_CERT_DIR``, exclude active/managed generated trust bundles and the
   ephemeral MITM CA cert, fail closed when roots are empty, and warn while
   ignoring invalid PEM root entries.
3. End-to-end ``CredentialMaskingHttpProxy`` MITM upstream TLS handshake using
   the default upstream SSLContext (``upstream_ssl_context=None``):
   - succeeds against a local TLS upstream signed by a custom startup CA set
     only via ``CODEX_CA_CERTIFICATE`` (injects real secret & scrubs response),
   - rejects a local TLS upstream signed by a pre-existing active ephemeral CA
     even when ``SSL_CERT_FILE`` points at that ephemeral bundle,
   - rejects a local TLS upstream signed by the proxy's own ``_mitm_ca``,
   - closes cleanly with zero ``ResourceWarning``.
"""
from __future__ import annotations

import asyncio
import base64
import datetime
import gc
import hashlib
import logging
import os
import ssl
import warnings
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from backend.network import credential_broker as cb
from backend.network.credential_broker import (
    CredentialBroker,
    CredentialMaskingHttpProxy,
    CredentialRule,
    _ACTIVE_GENERATED_TRUST_BUNDLE_PATHS,
    _CUSTOM_CA_ENV_KEYS,
    _EphemeralProxyCA,
    _GENERATED_TRUST_BUNDLE_LOCK,
    _build_upstream_tls_ssl_context,
    _extract_pem_cert_blocks,
    _is_current_generated_trust_bundle_path,
    _read_system_ca_bundle_bytes,
    is_managed_mitm_ca_trust_bundle_path,
)


def _clear_ca_env(monkeypatch) -> None:
    for key in (*_CUSTOM_CA_ENV_KEYS, "SSL_CERT_DIR"):
        monkeypatch.delenv(key, raising=False)


def _cert_ders(pem_bytes: bytes) -> set[bytes]:
    return {der for der, _norm in _extract_pem_cert_blocks(pem_bytes)}


def _make_ca(common_name: str) -> tuple[x509.Certificate, ec.EllipticCurvePrivateKey, bytes]:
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
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=True,
                crl_sign=True,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .sign(key, hashes.SHA256())
    )
    return cert, key, cert.public_bytes(serialization.Encoding.PEM)


def _make_leaf_ssl_context(
    hostname: str,
    ca_cert: x509.Certificate,
    ca_key: ec.EllipticCurvePrivateKey,
    tmp_dir: Path,
    tag: str,
) -> ssl.SSLContext:
    now = datetime.datetime.now(datetime.timezone.utc)
    leaf_key = ec.generate_private_key(ec.SECP256R1())
    leaf_cert = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, hostname)]))
        .issuer_name(ca_cert.subject)
        .public_key(leaf_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.SubjectAlternativeName([x509.DNSName(hostname)]), critical=False)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=True,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(
            x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),
            critical=False,
        )
        .sign(ca_key, hashes.SHA256())
    )
    cert_path = tmp_dir / f"{tag}-cert.pem"
    key_path = tmp_dir / f"{tag}-key.pem"
    cert_path.write_bytes(leaf_cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(
        leaf_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(certfile=str(cert_path), keyfile=str(key_path))
    return ctx


def _write_hash_bundle(directory: Path, payload: bytes) -> tuple[Path, str]:
    directory.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(payload).hexdigest()
    path = directory / f"ca-bundle-{digest}.pem"
    path.write_bytes(payload)
    return path, digest


# ---------------------------------------------------------------------------
# 1. is_managed_mitm_ca_trust_bundle_path (certs.rs:605-611)
# ---------------------------------------------------------------------------


def test_is_managed_mitm_ca_trust_bundle_path_matches_upstream_rules(
    monkeypatch, tmp_path: Path
):
    codex_home = tmp_path / "codex-home"
    proxy_dir = codex_home / "proxy"
    external_dir = proxy_dir / "external"
    other_dir = codex_home / "other"
    other_dir.mkdir(parents=True)
    monkeypatch.setenv("CODEX_HOME", str(codex_home))

    _cert, _key, ca_pem = _make_ca("Batch32 Managed CA")
    proxy_bundle, digest = _write_hash_bundle(proxy_dir, ca_pem)
    external_bundle, _ext_digest = _write_hash_bundle(external_dir, b"# ext\n" + ca_pem)
    wrong_dir_bundle, _other_digest = _write_hash_bundle(other_dir, ca_pem)

    assert not is_managed_mitm_ca_trust_bundle_path("")
    assert is_managed_mitm_ca_trust_bundle_path(str(proxy_bundle))
    assert is_managed_mitm_ca_trust_bundle_path(str(external_bundle))
    assert not is_managed_mitm_ca_trust_bundle_path(str(wrong_dir_bundle))

    # Uppercase hex hash filename must not match (certs.rs:597 {:x}).
    upper_bundle = proxy_dir / f"ca-bundle-{digest.upper()}.pem"
    upper_bundle.write_bytes(ca_pem)
    assert not is_managed_mitm_ca_trust_bundle_path(str(upper_bundle))

    # Stale non-hash filename must not match.
    stale_bundle = proxy_dir / "ca-bundle-123.pem"
    stale_bundle.write_bytes(ca_pem)
    assert not is_managed_mitm_ca_trust_bundle_path(str(stale_bundle))

    # Tampered hash-named file must not match.
    tampered_bundle = proxy_dir / f"ca-bundle-{hashlib.sha256(b'original').hexdigest()}.pem"
    tampered_bundle.write_bytes(b"tampered")
    assert not is_managed_mitm_ca_trust_bundle_path(str(tampered_bundle))

    # Unset CODEX_HOME falls back to ~/.codex/proxy(/external).
    home_dir = tmp_path / "home"
    home_proxy_dir = home_dir / ".codex" / "proxy"
    home_external_dir = home_proxy_dir / "external"
    home_bundle, _ = _write_hash_bundle(home_proxy_dir, ca_pem)
    home_ext_bundle, _ = _write_hash_bundle(home_external_dir, b"# home-ext\n" + ca_pem)
    monkeypatch.delenv("CODEX_HOME", raising=False)
    monkeypatch.setenv("HOME", str(home_dir))
    assert is_managed_mitm_ca_trust_bundle_path(str(home_bundle))
    assert is_managed_mitm_ca_trust_bundle_path(str(home_ext_bundle))
    assert not is_managed_mitm_ca_trust_bundle_path(str(proxy_bundle))

    # Non-existent or file CODEX_HOME returns False for non-ephemeral paths.
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "missing-codex-home"))
    assert not is_managed_mitm_ca_trust_bundle_path(str(proxy_bundle))
    not_a_dir = tmp_path / "codex-home-file"
    not_a_dir.write_text("file", encoding="utf-8")
    monkeypatch.setenv("CODEX_HOME", str(not_a_dir))
    assert not is_managed_mitm_ca_trust_bundle_path(str(proxy_bundle))

    # Active ephemeral _EphemeralProxyCA bundle (and symlink) is recognized while active.
    ca = _EphemeralProxyCA()
    eph_path = ca.ca_bundle_path
    eph_link = tmp_path / "eph-link.pem"
    os.symlink(eph_path, eph_link)
    try:
        assert is_managed_mitm_ca_trust_bundle_path(eph_path)
        assert is_managed_mitm_ca_trust_bundle_path(str(eph_link))
    finally:
        ca.close()
    assert not is_managed_mitm_ca_trust_bundle_path(eph_path)
    assert not is_managed_mitm_ca_trust_bundle_path(str(eph_link))


def test_is_current_generated_trust_bundle_path_uses_managed_ca_dir(
    monkeypatch, tmp_path: Path
):
    _clear_ca_env(monkeypatch)
    codex_home = tmp_path / "codex-home"
    proxy_dir = codex_home / "proxy"
    external_dir = proxy_dir / "external"
    monkeypatch.setenv("CODEX_HOME", str(codex_home))

    _c1, _k1, managed_ca_pem = _make_ca("Batch32 Managed Root")
    _c2, _k2, startup_ca_pem = _make_ca("Batch32 Startup Root")
    managed_bundle, _ = _write_hash_bundle(proxy_dir, managed_ca_pem)
    external_bundle, _ = _write_hash_bundle(external_dir, managed_ca_pem)
    startup_ca_path = tmp_path / "startup.pem"
    startup_ca_path.write_bytes(startup_ca_pem)

    assert _is_current_generated_trust_bundle_path(str(managed_bundle))
    assert _is_current_generated_trust_bundle_path(str(external_bundle))

    monkeypatch.setenv("SSL_CERT_FILE", str(external_bundle))
    monkeypatch.setenv("CURL_CA_BUNDLE", str(startup_ca_path))
    ders = _cert_ders(_read_system_ca_bundle_bytes())
    assert _cert_ders(managed_ca_pem).isdisjoint(ders)
    assert _cert_ders(startup_ca_pem).issubset(ders)


# ---------------------------------------------------------------------------
# 2. _build_upstream_tls_ssl_context (certs.rs:354-391)
# ---------------------------------------------------------------------------


def test_build_upstream_tls_ssl_context_accepts_startup_ca_and_excludes_mitm_ca(
    monkeypatch, tmp_path: Path
):
    _clear_ca_env(monkeypatch)
    codex_home = tmp_path / "codex-home"
    external_dir = codex_home / "proxy" / "external"
    monkeypatch.setenv("CODEX_HOME", str(codex_home))

    _c1, _k1, startup_ca_pem = _make_ca("Batch32 Custom Startup CA")
    _c2, _k2, fake_managed_pem = _make_ca("Batch32 Managed External Bundle CA")
    _c3, _k3, dir_ca_pem = _make_ca("Batch32 Cert Dir CA")
    startup_ca_path = tmp_path / "startup-ca.pem"
    startup_ca_path.write_bytes(startup_ca_pem)
    managed_external_bundle, _ = _write_hash_bundle(external_dir, fake_managed_pem)
    cert_dir = tmp_path / "cert-dir"
    cert_dir.mkdir()
    (cert_dir / "dir-ca.pem").write_bytes(dir_ca_pem)

    eph_ca = _EphemeralProxyCA()
    try:
        # Even if the ephemeral CA cert itself is dropped directly into SSL_CERT_DIR,
        # passing managed_ca_pem must exclude it from upstream TLS roots.
        (cert_dir / "eph-leak.pem").write_bytes(eph_ca._ca_pem)
        monkeypatch.setenv("SSL_CERT_FILE", eph_ca.ca_bundle_path)
        monkeypatch.setenv("REQUESTS_CA_BUNDLE", str(managed_external_bundle))
        monkeypatch.setenv("CODEX_CA_CERTIFICATE", str(startup_ca_path))
        monkeypatch.setenv("SSL_CERT_DIR", str(cert_dir))

        ctx = _build_upstream_tls_ssl_context(managed_ca_pem=eph_ca._ca_pem)
        assert ctx.check_hostname is True
        assert ctx.verify_mode == ssl.CERT_REQUIRED
        assert ctx.minimum_version == ssl.TLSVersion.TLSv1_2

        loaded_ders = set(ctx.get_ca_certs(binary_form=True))
        assert _cert_ders(startup_ca_pem).issubset(loaded_ders)
        assert _cert_ders(dir_ca_pem).issubset(loaded_ders)
        assert _cert_ders(eph_ca._ca_pem).isdisjoint(loaded_ders)
        assert _cert_ders(fake_managed_pem).isdisjoint(loaded_ders)

        # Empty-roots fail-closed: must NOT fall back to load_default_certs() / SSL_CERT_FILE.
        monkeypatch.setattr(cb, "_read_system_ca_bundle_bytes", lambda **_kw: b"")
        baseline_ders = set(ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT).get_ca_certs(binary_form=True))
        empty_ctx = _build_upstream_tls_ssl_context(managed_ca_pem=eph_ca._ca_pem)
        empty_ders = set(empty_ctx.get_ca_certs(binary_form=True))
        assert empty_ders == baseline_ders
        assert _cert_ders(eph_ca._ca_pem).isdisjoint(empty_ders)
        assert _cert_ders(startup_ca_pem).isdisjoint(empty_ders)
    finally:
        eph_ca.close()


def test_build_upstream_tls_ssl_context_ignores_invalid_cert_with_warning(
    monkeypatch, tmp_path: Path, caplog
):
    _clear_ca_env(monkeypatch)
    _c1, _k1, valid_ca_pem = _make_ca("Batch32 Valid Root")
    bad_der_b64 = base64.b64encode(b"not-a-valid-x509-certificate")
    invalid_pem = (
        b"-----BEGIN CERTIFICATE-----\n"
        + bad_der_b64
        + b"\n-----END CERTIFICATE-----\n"
    )
    monkeypatch.setattr(
        cb,
        "_read_system_ca_bundle_bytes",
        lambda **_kw: valid_ca_pem + invalid_pem,
    )

    with caplog.at_level(logging.WARNING, logger="backend.network.credential_broker"):
        ctx = _build_upstream_tls_ssl_context()

    loaded_ders = set(ctx.get_ca_certs(binary_form=True))
    assert _cert_ders(valid_ca_pem).issubset(loaded_ders)
    assert any("ignored 1 invalid" in rec.getMessage() for rec in caplog.records)


# ---------------------------------------------------------------------------
# 3. Local TLS upstream MITM E2E (zero ResourceWarning)
# ---------------------------------------------------------------------------


def test_mitm_proxy_default_upstream_ssl_context_handshake_and_rejects_mitm_ca_e2e(
    monkeypatch, tmp_path: Path
):
    _clear_ca_env(monkeypatch)
    real_secret = "sk_batch32_real_upstream_secret"
    allowed_host = "api.batch32.test"
    eph_ca_host = "eph.batch32.test"
    self_ca_host = "self.batch32.test"

    startup_cert, startup_key, startup_pem = _make_ca("Batch32 E2E Startup CA")
    startup_ca_path = tmp_path / "e2e-startup-ca.pem"
    startup_ca_path.write_bytes(startup_pem)

    # Pre-existing active ephemeral CA whose bundle is exposed via SSL_CERT_FILE.
    pre_existing_ca = _EphemeralProxyCA()
    pre_existing_ca_real = os.path.realpath(pre_existing_ca.ca_bundle_path)

    received_auth_headers: list[str] = []

    async def _run_e2e() -> None:
        upstream_startup_ssl = _make_leaf_ssl_context(
            allowed_host, startup_cert, startup_key, tmp_path, "startup"
        )
        upstream_eph_ssl = _make_leaf_ssl_context(
            eph_ca_host,
            pre_existing_ca._ca_cert,
            pre_existing_ca._ca_key,
            tmp_path,
            "eph",
        )

        async def _handle_upstream(
            u_reader: asyncio.StreamReader, u_writer: asyncio.StreamWriter
        ) -> None:
            try:
                head = await asyncio.wait_for(u_reader.readuntil(b"\r\n\r\n"), timeout=10.0)
                text = head.decode("latin-1", errors="replace")
                auth_val = ""
                for line in text.split("\r\n")[1:]:
                    if line.lower().startswith("authorization:"):
                        auth_val = line.split(":", 1)[1].strip()
                received_auth_headers.append(auth_val)
                # Deliberately echo the real secret so we also verify scrubbing.
                payload = f'{{"echo":"{auth_val}"}}'.encode("utf-8")
                u_writer.write(
                    (
                        "HTTP/1.1 200 OK\r\n"
                        "Content-Type: application/json\r\n"
                        f"Content-Length: {len(payload)}\r\n"
                        "Connection: close\r\n\r\n"
                    ).encode("latin-1")
                    + payload
                )
                await u_writer.drain()
            except Exception:
                pass
            finally:
                u_writer.close()
                try:
                    await u_writer.wait_closed()
                except Exception:
                    pass

        srv_startup = await asyncio.start_server(
            _handle_upstream, "127.0.0.1", 0, ssl=upstream_startup_ssl
        )
        srv_eph = await asyncio.start_server(
            _handle_upstream, "127.0.0.1", 0, ssl=upstream_eph_ssl
        )
        srv_self: asyncio.AbstractServer | None = None
        proxy: CredentialMaskingHttpProxy | None = None
        try:
            startup_port = int(srv_startup.sockets[0].getsockname()[1])
            eph_port = int(srv_eph.sockets[0].getsockname()[1])

            # Put custom startup CA ONLY in CODEX_CA_CERTIFICATE (not SSL_CERT_FILE),
            # while SSL_CERT_FILE points to the active ephemeral CA bundle.
            monkeypatch.setenv("CODEX_CA_CERTIFICATE", str(startup_ca_path))
            monkeypatch.setenv("SSL_CERT_FILE", pre_existing_ca.ca_bundle_path)

            async def _fake_resolve(norm_host: str, _port: int) -> tuple[str | None, str]:
                if norm_host in {allowed_host, eph_ca_host, self_ca_host}:
                    return "127.0.0.1", ""
                return None, "unexpected_host"

            monkeypatch.setattr(cb, "_resolve_and_validate_pinned_ip", _fake_resolve)

            broker = CredentialBroker(
                [
                    CredentialRule(
                        env_var="OPENAI_API_KEY",
                        secret_value=real_secret,
                        allowed_hosts=(allowed_host, eph_ca_host, self_ca_host),
                        # Local loopback TLS server binds an ephemeral port instead of 443.
                        require_https=False,
                    )
                ]
            )
            dummy_token = broker.dummy_tokens["OPENAI_API_KEY"]

            proxy = CredentialMaskingHttpProxy(
                broker,
                allowed_hosts=(allowed_host, eph_ca_host, self_ca_host),
                enable_https_mitm=True,
                # Deliberately None to exercise the default upstream SSLContext path.
                upstream_ssl_context=None,
            )
            await proxy.start()
            assert proxy._mitm_ca is not None
            assert proxy._default_upstream_ssl_context is not None

            # Verify upstream signed by proxy's own _mitm_ca is also rejected.
            upstream_self_ssl = _make_leaf_ssl_context(
                self_ca_host,
                proxy._mitm_ca._ca_cert,
                proxy._mitm_ca._ca_key,
                tmp_path,
                "self",
            )
            srv_self = await asyncio.start_server(
                _handle_upstream, "127.0.0.1", 0, ssl=upstream_self_ssl
            )
            self_port = int(srv_self.sockets[0].getsockname()[1])
            monkeypatch.setattr(
                cb,
                "_ALLOWED_CONNECT_PORTS",
                frozenset({443, startup_port, eph_port, self_port}),
            )

            proxy_port = proxy._bound_port
            ca_bundle_path = proxy.ca_cert_path

            async def _call(host: str, port: int) -> tuple[int, str]:
                reader, writer = await asyncio.open_connection("127.0.0.1", proxy_port)
                try:
                    writer.write(
                        (
                            f"CONNECT {host}:{port} HTTP/1.1\r\n"
                            f"Host: {host}:{port}\r\n\r\n"
                        ).encode("latin-1")
                    )
                    await writer.drain()
                    connect_head = await asyncio.wait_for(
                        reader.readuntil(b"\r\n\r\n"), timeout=10.0
                    )
                    assert b"200 Connection Established" in connect_head

                    client_ssl = ssl.create_default_context(cafile=ca_bundle_path)
                    await asyncio.wait_for(
                        writer.start_tls(client_ssl, server_hostname=host),
                        timeout=10.0,
                    )
                    writer.write(
                        (
                            "GET /v1/echo HTTP/1.1\r\n"
                            f"Host: {host}:{port}\r\n"
                            f"Authorization: Bearer {dummy_token}\r\n"
                            "Connection: close\r\n\r\n"
                        ).encode("latin-1")
                    )
                    await writer.drain()
                    raw_resp = await asyncio.wait_for(reader.read(), timeout=10.0)
                    head_raw, _, body_raw = raw_resp.partition(b"\r\n\r\n")
                    first_line = head_raw.split(b"\r\n", 1)[0].decode(
                        "latin-1", errors="replace"
                    )
                    return int(first_line.split(" ", 2)[1]), body_raw.decode(
                        "utf-8", errors="replace"
                    )
                finally:
                    writer.close()
                    try:
                        await writer.wait_closed()
                    except Exception:
                        pass

            # 1) Custom startup CA via CODEX_CA_CERTIFICATE succeeds cleanly.
            ok_code, ok_body = await _call(allowed_host, startup_port)
            assert ok_code == 200
            assert f"Bearer {real_secret}" in received_auth_headers
            assert real_secret not in ok_body
            assert "[REDACTED:OPENAI_API_KEY]" in ok_body

            # 2) Active ephemeral CA exposed via SSL_CERT_FILE is rejected upstream.
            eph_code, eph_body = await _call(eph_ca_host, eph_port)
            assert eph_code == 502
            assert "CERTIFICATE_VERIFY_FAILED" in eph_body or "verify failed" in eph_body.lower()

            # 3) Proxy's own ephemeral MITM CA is not self-trusted upstream.
            self_code, self_body = await _call(self_ca_host, self_port)
            assert self_code == 502
            assert "CERTIFICATE_VERIFY_FAILED" in self_body or "verify failed" in self_body.lower()
        finally:
            if proxy is not None:
                await proxy.aclose()
            for srv in (srv_self, srv_eph, srv_startup):
                if srv is not None:
                    srv.close()
                    await srv.wait_closed()

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", ResourceWarning)
        try:
            asyncio.run(_run_e2e())
        finally:
            pre_existing_ca.close()
        gc.collect()

    resource_warnings = [w for w in caught if issubclass(w.category, ResourceWarning)]
    assert resource_warnings == [], [str(w.message) for w in resource_warnings]
    with _GENERATED_TRUST_BUNDLE_LOCK:
        assert pre_existing_ca_real not in _ACTIVE_GENERATED_TRUST_BUNDLE_PATHS
