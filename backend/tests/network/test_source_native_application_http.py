"""Actual Source371 transport, policy, strict TLS and owned native response lifetime."""
from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import select
import ssl
import threading
import time

import httpx
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from backend.application_network import (
    ApplicationNetworkController, ApplicationNetworkDenied, DestinationPolicy,
    SourceHttpOptions, application_http_client,
)
from backend.network.native import NativeNetworkRuntime, SOURCE_COMMIT, SourceTransportError


@pytest.fixture
def tls_material(tmp_path):
    now = datetime.now(timezone.utc)
    def key():
        return rsa.generate_private_key(public_exponent=65537, key_size=2048)
    def certificate(name, private, issuer, signer, *, ca=False, client=False):
        subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
        builder = (x509.CertificateBuilder().subject_name(subject).issuer_name(issuer or subject)
            .public_key(private.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(minutes=5)).not_valid_after(now + timedelta(days=1))
            .add_extension(x509.BasicConstraints(ca=ca, path_length=None), critical=True))
        if not ca:
            builder = builder.add_extension(x509.ExtendedKeyUsage([
                ExtendedKeyUsageOID.CLIENT_AUTH if client else ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        if not ca and not client:
            builder = builder.add_extension(x509.SubjectAlternativeName([
                x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), critical=False)
        return builder.sign(signer or private, hashes.SHA256())
    root_key = key()
    root = certificate("Source local fixture root", root_key, None, None, ca=True)
    root_pem = root.public_bytes(serialization.Encoding.PEM)
    def identity(name, *, client=False):
        private = key()
        cert = certificate(name, private, root.subject, root_key, client=client)
        return (cert.public_bytes(serialization.Encoding.PEM),
            private.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption()))
    cert, private = identity("Source server")
    client_cert, client_key = identity("Source client", client=True)
    for name, content in [("root.pem", root_pem), ("server.pem", cert), ("server.key", private)]:
        (tmp_path / name).write_bytes(content)
    return {"directory": tmp_path, "root": root_pem.decode(),
        "identity": (client_cert + client_key).decode()}


class Endpoint(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_GET(self):
        self.handle_request()

    def do_POST(self):
        self.handle_request()

    def handle_request(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        self.server.received.append({"method": self.command, "target": self.path,
            "authorization": self.headers.get("Authorization"), "body": body,
            "headers": dict(self.headers),
            "clientCertificate": bool(self.connection.getpeercert()) if isinstance(self.connection, ssl.SSLSocket) else False})
        self.server.started.set()
        if self.path.endswith("/delay"):
            time.sleep(0.15)
        if self.path.endswith("/hold-headers"):
            self.server.release_headers.wait(timeout=5)
            self.close_connection = True
            return
        if self.path.endswith("/redirect"):
            self.send_response(302)
            self.send_header("Location", self.server.redirect_target)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.path.endswith("/idle"):
            self.send_response(200)
            self.send_header("Content-Length", "100")
            self.end_headers()
            self.wfile.write(b"x")
            self.wfile.flush()
            self.server.body_started.set()
            self.close_connection = True
            deadline = time.monotonic() + 20.0
            exit_reason = "deadline"
            while not self.server.stop_idle.is_set() and time.monotonic() < deadline:
                has_pending = isinstance(self.connection, ssl.SSLSocket) and self.connection.pending() > 0
                if not has_pending:
                    try:
                        readable, _, _ = select.select([self.connection], [], [], 0.2)
                    except (OSError, ValueError) as exc:
                        exit_reason = f"select_error:{exc}"
                        self.server.response_closed.set()
                        break
                    if not readable:
                        continue
                self.connection.settimeout(0.5)
                try:
                    chunk = self.connection.recv(1)
                except (TimeoutError, ssl.SSLWantReadError, ssl.SSLWantWriteError):
                    continue
                except OSError as exc:
                    exit_reason = f"recv_error:{exc}"
                    self.server.response_closed.set()
                    break
                if chunk == b"":
                    exit_reason = "eof"
                    self.server.response_closed.set()
                    break
            else:
                if self.server.stop_idle.is_set():
                    exit_reason = "stop_idle"
            self.server.idle_exit_reason = exit_reason
            return
        response = b"owned-response-error" if self.path.endswith("/error") else json.dumps({"ok": True}).encode()
        self.send_response(503 if self.path.endswith("/error") else 200)
        self.send_header("Content-Type", "application/json")
        if self.path.endswith("/error"):
            self.send_header("Retry-After", "1")
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        try:
            self.wfile.write(response)
        except OSError:
            pass


@pytest.fixture
def endpoint_factory(tls_material, tmp_path):
    servers = []
    def start(*, tls=False, require_identity=False):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Endpoint)
        server.daemon_threads = True
        server.received = []
        server.release_headers = threading.Event()
        server.stop_idle = threading.Event()
        server.idle_exit_reason = None
        server.started, server.body_started, server.response_closed = (threading.Event() for _ in range(3))
        if tls:
            directory = tls_material["directory"]
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            if hasattr(context, "num_tickets"):
                context.num_tickets = 0
            context.load_cert_chain(directory / "server.pem", directory / "server.key")
            if require_identity:
                context.verify_mode = ssl.CERT_REQUIRED
                context.load_verify_locations(directory / "root.pem")
            server.socket = context.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        servers.append((server, thread))
        return server, f"{'https' if tls else 'http'}://localhost:{server.server_port}"
    yield start
    (tmp_path / "actual-http-requests.json").write_text(json.dumps([
        {"port": server.server_port, "requests": [
            {**row, "body": row["body"].decode("utf-8", errors="replace")}
            for row in server.received]} for server, _ in servers], indent=2) + "\n")
    for server, thread in servers:
        server.stop_idle.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


@pytest.mark.asyncio
@pytest.mark.parametrize("credential", ["", " ", "  owned-key  "])
async def test_actual_source_get_post_preserve_literal_header_bytes(endpoint_factory, credential):
    server, url = endpoint_factory()
    async with application_http_client(url, proxy_mode="direct",
            source_options=SourceHttpOptions(codex_default_headers=False)) as client:
        assert (await client.get(url, headers={"Authorization": "Bearer " + credential})).json() == {"ok": True}
        assert (await client.post(url, headers={"Authorization": "Bearer " + credential},
            json={"owned": "payload"})).json() == {"ok": True}
    assert [row["authorization"] for row in server.received] == ["Bearer " + credential] * 2
    assert [row["method"] for row in server.received] == ["GET", "POST"]
    assert json.loads(server.received[1]["body"]) == {"owned": "payload"}


@pytest.mark.asyncio
async def test_source_total_timeout_and_no_httpx_phase_projection(endpoint_factory):
    server, url = endpoint_factory()
    async with application_http_client(url, proxy_mode="direct",
            source_options=SourceHttpOptions(codex_default_headers=False)) as client:
        assert (await client.get(url + "/delay", timeout=httpx.Timeout(0.001))).status_code == 200
    # Leave time for the loopback connection under load. Hold the response until
    # the native deadline fires, independent of the short delay tested above.
    try:
        async with application_http_client(url, proxy_mode="direct",
                source_options=SourceHttpOptions(timeout_milliseconds=1000, codex_default_headers=False)) as client:
            with pytest.raises(SourceTransportError) as failure:
                await client.get(url + "/hold-headers")
    finally:
        server.release_headers.set()
    assert failure.value.variant == "Timeout"
    assert failure.value.data["sourceCommit"] == SOURCE_COMMIT
    assert len(server.received) == 2
    assert [row["target"] for row in server.received] == ["/delay", "/hold-headers"]


@pytest.mark.asyncio
async def test_source_typed_http_and_response_limit_are_preserved(endpoint_factory):
    _, url = endpoint_factory()
    async with application_http_client(url, proxy_mode="direct",
            source_options=SourceHttpOptions(codex_default_headers=False)) as client:
        with pytest.raises(SourceTransportError) as failure:
            await client.get(url + "/error")
        assert failure.value.variant == "Http" and failure.value.status_code == 503
        assert failure.value.data["body"] == "owned-response-error"
        assert failure.value.response.headers["retry-after"] == "1"
        assert failure.value.retry_deadline is not None and failure.value.retryable
        with pytest.raises(SourceTransportError) as limited:
            request = client.build_request("GET", url)
            request.extensions["source_response_body_limit_bytes"] = 3
            await client.send(request)
        assert limited.value.variant == "ResponseTooLarge"
        assert limited.value.data["maxBytes"] == 3


@pytest.mark.asyncio
async def test_direct_tls_identity_root_bypass_inherited_proxy(endpoint_factory, tls_material, monkeypatch):
    proxy, proxy_url = endpoint_factory()
    target, url = endpoint_factory(tls=True, require_identity=True)
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.setenv(name, proxy_url)
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.setenv(name, "")
    options = SourceHttpOptions(root_certificate_pem=tls_material["root"],
        client_identity_pem=tls_material["identity"], codex_default_headers=False)
    async with application_http_client(url, proxy_mode="direct", source_options=options) as client:
        assert (await client.get(url)).json() == {"ok": True}
    assert target.received[0]["clientCertificate"]
    assert not proxy.received


@pytest.mark.asyncio
async def test_inherited_proxy_is_source_reqwest_route(endpoint_factory, monkeypatch):
    proxy, proxy_url = endpoint_factory()
    target, url = endpoint_factory()
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        monkeypatch.setenv(name, proxy_url)
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.setenv(name, "")
    async with application_http_client(url, source_options=SourceHttpOptions(codex_default_headers=False)) as client:
        assert (await client.get(url + "/owned-proxy")).json() == {"ok": True}
    assert proxy.received[0]["target"] == url + "/owned-proxy"
    assert not target.received


@pytest.mark.asyncio
async def test_tls_redirect_admits_every_destination_in_source_policy(endpoint_factory, tls_material):
    initial, url = endpoint_factory(tls=True)
    denied, target = endpoint_factory(tls=True)
    initial.redirect_target = target.replace("localhost", "127.0.0.1") + "/denied"
    native = NativeNetworkRuntime()
    controller = ApplicationNetworkController()
    controller.publish(0, DestinationPolicy(frozenset({"localhost"})))
    controller.bind_native_runtime(lambda: native)
    options = SourceHttpOptions(root_certificate_pem=tls_material["root"], codex_default_headers=False)
    try:
        async with application_http_client(url, policy=controller.policy.for_current_generation(),
                proxy_mode="direct", source_options=options) as client:
            with pytest.raises(SourceTransportError) as failure:
                await client.get(url + "/redirect")
        assert failure.value.variant == "Policy" and failure.value.reason == "Destination"
        assert len(initial.received) == 1 and not denied.received
    finally:
        await native.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("boundary", ["headers", "body", "idle"])
async def test_source_request_cancel_or_revoke_closes_actual_socket(endpoint_factory, tls_material, boundary):
    server, url = endpoint_factory(tls=True)
    native = NativeNetworkRuntime()
    controller = ApplicationNetworkController()
    controller.publish(0, DestinationPolicy(frozenset({"localhost"})))
    controller.bind_native_runtime(lambda: native)
    options = SourceHttpOptions(root_certificate_pem=tls_material["root"], codex_default_headers=False)
    try:
        async with application_http_client(url, policy=controller.policy.for_current_generation(),
                proxy_mode="direct", source_options=options) as client:
            if boundary == "headers":
                task = asyncio.create_task(client.get(url + "/delay"))
                assert await asyncio.to_thread(server.started.wait, 2)
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            else:
                request = client.build_request("GET", url + "/idle")
                response = await client.send(request, stream=True)
                assert await asyncio.to_thread(server.body_started.wait, 2)
                if boundary == "body":
                    task = asyncio.create_task(response.aread())
                    await asyncio.sleep(0.02)
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                else:
                    controller.invalidate()
                    assert await asyncio.to_thread(server.response_closed.wait, 2)
                    with pytest.raises(ApplicationNetworkDenied):
                        await response.aread()
                await response.aclose()
                assert await asyncio.to_thread(server.response_closed.wait, 2)
    finally:
        await native.aclose()



@pytest.mark.asyncio
async def test_source_tls_rejects_unknown_root_and_requires_client_identity(endpoint_factory, tls_material):
    server, url = endpoint_factory(tls=True, require_identity=True)
    options = SourceHttpOptions(codex_default_headers=False)
    for incomplete in [options, replace(options, root_certificate_pem=tls_material["root"])]:
        async with application_http_client(url, proxy_mode="direct", source_options=incomplete) as client:
            with pytest.raises(SourceTransportError) as failure:
                await client.get(url)
            assert failure.value.variant in {"Connection", "Network"}
    assert not server.received


@pytest.mark.asyncio
@pytest.mark.parametrize("protect", [False, True])
async def test_source_redirect_retains_public_headers_and_applies_sensitive_protection(
        endpoint_factory, protect):
    first, url = endpoint_factory()
    target, destination = endpoint_factory()
    first.redirect_target = destination + "/final"
    options = SourceHttpOptions(codex_default_headers=False, sensitive_header_protection=protect)
    headers = {"Authorization": "Bearer owned-redirect-secret", "X-Api-Key": "owned-header-secret",
        "X-Public": "owned-public"}
    async with application_http_client(url, proxy_mode="direct", source_options=options) as client:
        assert (await client.get(url + "/redirect", headers=headers)).json() == {"ok": True}
    assert first.received[0]["authorization"] == headers["Authorization"]
    final = {key.lower(): value for key, value in target.received[0]["headers"].items()}
    assert "authorization" not in final
    assert final.get("x-api-key") == (None if protect else headers["X-Api-Key"])
    assert final["x-public"] == "owned-public"


@pytest.mark.asyncio
async def test_source_cancel_one_response_keeps_same_client_sibling_alive(endpoint_factory):
    server, url = endpoint_factory()
    options = SourceHttpOptions(codex_default_headers=False)
    async with application_http_client(url, proxy_mode="direct", source_options=options) as client:
        response = await client.send(client.build_request("GET", url + "/idle"), stream=True)
        assert await asyncio.to_thread(server.body_started.wait, 2)
        pending = asyncio.create_task(response.aread())
        await asyncio.sleep(0)
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        await response.aclose()
        assert await asyncio.to_thread(server.response_closed.wait, 2)
        assert (await client.get(url + "/sibling")).json() == {"ok": True}
    assert len(server.received) == 2
