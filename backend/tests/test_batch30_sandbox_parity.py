"""Batch 30 W2 parity & regression tests.

Covers:
1. ``CredentialMaskingHttpProxy.start()`` cleans up ``_EphemeralProxyCA``
   (unlinks ephemeral CA PEM bundle and resets ``_mitm_ca = None``,
   ``_server = None``, ``_bound_port = 0``) when ``asyncio.start_server()``
   fails (real OS ``EADDRINUSE``, ``CancelledError``, and post-bind failure).
2. ``CredentialMaskingHttpProxy.aclose()`` cleans up ``_mitm_ca`` even when
   ``_server is None`` and resets ``_bound_port = 0`` / ``url == ""``.
3. ``_CredentialProxyRuntime.ensure_proxy_session_with_ca_env`` cleans up
   proxy and CA bundle when ``start()`` fails or times out.
4. ``apply_network_toml_mitm`` matches upstream
   ``codex-rs/config/src/permissions_toml.rs:588-591`` and
   ``codex-rs/network-proxy/src/config/standalone.rs:95-96`` for
   ``mode="limited"`` even when neither ``mitm`` nor ``mitm_hooks`` is
   explicitly provided, and preserves explicit ``mitm=True`` with empty
   ``mitm_hooks``.
5. ``capture_thread_network_policy`` normalizes ``mode="limited"`` across
   ``active_permission_profile``, ``permissions``, and legacy
   ``sandbox.network`` paths.
6. Real ``minicode-network`` binary contract verification for
   ``mode="limited"`` without explicit ``mitm``/``mitm_hooks`` and
   ``mode="full"`` with explicit ``mitm=True`` + ``mitm_hooks=[]``.
"""
from __future__ import annotations

import asyncio
import glob
import os
import socket
import sys
import tempfile
from types import SimpleNamespace

import pytest

from backend.network.credential_broker import (
    CredentialBroker,
    CredentialMaskingHttpProxy,
    CredentialRule,
    _CredentialProxyRuntime,
    _EphemeralProxyCA,
)
from backend.network.native import ExecutorRpcError, NativeNetworkRuntime
from backend.network.policy import capture_thread_network_policy
from backend.permissions.profiles import apply_network_toml_mitm


def _make_broker() -> CredentialBroker:
    return CredentialBroker(
        [
            CredentialRule(
                env_var="MINICODE_TEST_API_TOKEN",
                secret_value="sk-batch30-secret-value",
                allowed_hosts=("api.example.com",),
            )
        ]
    )


def _proxy_ca_files() -> set[str]:
    return set(glob.glob(os.path.join(tempfile.gettempdir(), "minicode-proxy-ca-*.pem")))


def _stack(effective: dict, *, constraints: dict | None = None):
    return SimpleNamespace(
        effective_config=lambda: effective,
        requirements=SimpleNamespace(network_constraints=constraints or {}),
    )


# ---------------------------------------------------------------------------
# 1. CredentialMaskingHttpProxy CA start-failure & aclose cleanup
# ---------------------------------------------------------------------------


def test_proxy_start_real_eaddrinuse_cleans_up_ephemeral_ca():
    """Real OS EADDRINUSE during asyncio.start_server() must unlink CA bundle."""

    async def _run() -> None:
        blocker = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        blocker.bind(("127.0.0.1", 0))
        blocker.listen(1)
        occupied_port = blocker.getsockname()[1]
        before_files = _proxy_ca_files()
        proxy = CredentialMaskingHttpProxy(
            _make_broker(),
            host="127.0.0.1",
            port=occupied_port,
            enable_https_mitm=True,
        )
        try:
            with pytest.raises(OSError):
                await proxy.start()
            assert proxy._mitm_ca is None
            assert proxy._server is None
            assert proxy._bound_port == 0
            assert proxy.url == ""
            assert proxy.ca_cert_path == ""
            assert _proxy_ca_files() == before_files
        finally:
            await proxy.aclose()
            blocker.close()

    asyncio.run(_run())


def test_proxy_start_cancelled_and_post_bind_failure_clean_up_ca(monkeypatch):
    """CancelledError and post-bind failure must close CA and any bound server."""

    async def _run_cancelled() -> None:
        created_paths: list[str] = []
        orig_init = _EphemeralProxyCA.__init__

        def _tracking_init(self) -> None:
            orig_init(self)
            created_paths.append(self.ca_bundle_path)

        async def _raise_cancelled(*_args, **_kwargs):
            raise asyncio.CancelledError("simulated cancel")

        monkeypatch.setattr(_EphemeralProxyCA, "__init__", _tracking_init)
        monkeypatch.setattr(asyncio, "start_server", _raise_cancelled)

        proxy = CredentialMaskingHttpProxy(_make_broker(), enable_https_mitm=True)
        with pytest.raises(asyncio.CancelledError):
            await proxy.start()
        assert len(created_paths) == 1
        assert not os.path.exists(created_paths[0])
        assert proxy._mitm_ca is None
        assert proxy._server is None
        assert proxy._bound_port == 0
        assert proxy.url == ""

    asyncio.run(_run_cancelled())

    async def _run_post_bind() -> None:
        closed_flag = {"server": False}
        created_paths: list[str] = []
        orig_init = _EphemeralProxyCA.__init__

        def _tracking_init(self) -> None:
            orig_init(self)
            created_paths.append(self.ca_bundle_path)

        class _BadSocket:
            def getsockname(self):
                raise OSError("getsockname boom")

        class _FakeServer:
            sockets = [_BadSocket()]

            def close(self) -> None:
                closed_flag["server"] = True

        async def _fake_start_server(*_args, **_kwargs):
            return _FakeServer()

        monkeypatch.setattr(_EphemeralProxyCA, "__init__", _tracking_init)
        monkeypatch.setattr(asyncio, "start_server", _fake_start_server)

        proxy = CredentialMaskingHttpProxy(_make_broker(), enable_https_mitm=True)
        with pytest.raises(OSError, match="getsockname boom"):
            await proxy.start()
        assert closed_flag["server"] is True
        assert len(created_paths) == 1
        assert not os.path.exists(created_paths[0])
        assert proxy._mitm_ca is None
        assert proxy._server is None
        assert proxy._bound_port == 0
        assert proxy.url == ""

    asyncio.run(_run_post_bind())


def test_proxy_aclose_cleans_up_ca_when_server_is_none():
    """aclose() must unlink _mitm_ca and reset state even when _server is None."""

    async def _run() -> None:
        proxy = CredentialMaskingHttpProxy(_make_broker(), enable_https_mitm=True)
        ca = _EphemeralProxyCA()
        ca_path = ca.ca_bundle_path
        assert os.path.isfile(ca_path)
        proxy._mitm_ca = ca
        proxy._bound_port = 12345
        assert proxy._server is None

        await proxy.aclose()
        assert proxy._mitm_ca is None
        assert proxy._server is None
        assert proxy._bound_port == 0
        assert proxy.url == ""
        assert proxy.ca_cert_path == ""
        assert not os.path.exists(ca_path)

        # Idempotent second close must not raise.
        await proxy.aclose()

    asyncio.run(_run())


def test_proxy_runtime_cleans_up_when_start_fails(monkeypatch):
    """_CredentialProxyRuntime must not leak CA files when proxy.start() fails."""
    before_files = _proxy_ca_files()
    runtime = _CredentialProxyRuntime()

    async def _fail_start_server(*_args, **_kwargs):
        raise OSError("bind failed")

    monkeypatch.setattr(asyncio, "start_server", _fail_start_server)
    try:
        url, _bound, ca_path, ca_env = runtime.ensure_proxy_session_with_ca_env(_make_broker())
        assert url == ""
        assert ca_path == ""
        assert ca_env == {}
        assert runtime._proxies == {}
        assert _proxy_ca_files() == before_files
    finally:
        runtime.shutdown()


# ---------------------------------------------------------------------------
# 2. apply_network_toml_mitm & capture_thread_network_policy (limited mode)
# ---------------------------------------------------------------------------


def test_apply_network_toml_mitm_limited_mode_without_mitm_keys():
    """Matches permissions_toml.rs:588-591 and standalone.rs:95-96."""
    # Neither mitm nor mitm_hooks supplied in mode="limited" -> mitm MUST be True.
    limited_bare = apply_network_toml_mitm({"enabled": True, "mode": "limited"})
    assert limited_bare["mitm"] is True
    assert "mitm_hooks" not in limited_bare

    # Case & whitespace normalization for mode="limited".
    limited_ws = apply_network_toml_mitm({"enabled": True, "mode": " LIMITED "})
    assert limited_ws["mitm"] is True

    # Explicit mitm=False in limited mode is overridden to True (upstream rule).
    limited_false = apply_network_toml_mitm({"enabled": True, "mode": "limited", "mitm": False})
    assert limited_false["mitm"] is True

    limited_false_hooks = apply_network_toml_mitm(
        {"enabled": True, "mode": "limited", "mitm": False, "mitm_hooks": []}
    )
    assert limited_false_hooks["mitm"] is True

    # Explicit mitm=True with empty mitm_hooks in full mode MUST NOT be clobbered.
    full_explicit_true = apply_network_toml_mitm(
        {
            "enabled": True,
            "mode": "full",
            "mitm": True,
            "mitm_hooks": [],
            "credential_broker": True,
        }
    )
    assert full_explicit_true["mitm"] is True

    # Full mode with mitm=False / omitted stays False.
    full_false_hooks = apply_network_toml_mitm(
        {"enabled": True, "mode": "full", "mitm": False, "mitm_hooks": []}
    )
    assert full_false_hooks["mitm"] is False
    full_empty_hooks = apply_network_toml_mitm({"enabled": True, "mode": "full", "mitm_hooks": []})
    assert full_empty_hooks["mitm"] is False

    # Omitted mode without mitm/mitm_hooks leaves dict untouched.
    plain = {"enabled": True, "domains": {}}
    assert apply_network_toml_mitm(plain) == plain


@pytest.mark.parametrize("path_kind", ["active_permission_profile", "permissions", "legacy_sandbox"])
def test_capture_thread_network_policy_sets_mitm_for_limited_mode(path_kind):
    net_cfg = {"enabled": True, "mode": "limited"}
    if path_kind == "active_permission_profile":
        effective = {"active_permission_profile": {"id": "ro-net", "network": net_cfg}}
    elif path_kind == "permissions":
        effective = {"permissions": {"network": net_cfg}}
    else:
        effective = {"sandbox": {"enabled": True, "network": {"mode": "limited"}}}

    draft = capture_thread_network_policy(_stack(effective))
    assert draft.controller is not None
    assert draft.controller["mode"] == "limited"
    assert draft.controller["mitm"] is True
    assert draft.controller["enabled"] is True


def test_minicode_network_binary_limited_mode_without_mitm_keys():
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

    # mode="limited" without mitm/mitm_hooks -> apply_network_toml_mitm sets mitm=True
    # so remote_config.rs:195-203 rejects it when credential_broker=False.
    with pytest.raises(
        ExecutorRpcError,
        match="remote exec-server network proxy does not support MITM",
    ):
        native.inspect_sync(
            {
                **base_input,
                "controller": apply_network_toml_mitm({"enabled": True, "mode": "limited"}),
            }
        )

    # mode="limited" + credential_broker=True without explicit mitm/mitm_hooks now succeeds
    # (previously crashed with "network.credential_broker requires network.mitm = true").
    broker_limited = native.inspect_sync(
        {
            **base_input,
            "controller": apply_network_toml_mitm(
                {"enabled": True, "mode": "limited", "credential_broker": True}
            ),
        }
    )
    assert broker_limited["enabled"] is True
    assert broker_limited["remoteLaunch"]["proxy"]["credentialMasking"] is True

    # mode="full" + mitm=True + mitm_hooks=[] + credential_broker=True now succeeds
    # (previously clobbered mitm to False and failed state.rs:84).
    broker_full = native.inspect_sync(
        {
            **base_input,
            "controller": apply_network_toml_mitm(
                {
                    "enabled": True,
                    "mode": "full",
                    "mitm": True,
                    "mitm_hooks": [],
                    "credential_broker": True,
                }
            ),
        }
    )
    assert broker_full["enabled"] is True
    assert broker_full["remoteLaunch"]["proxy"]["credentialMasking"] is True

    # enabled=False + mode="limited" without mitm/mitm_hooks stays allowed (remote_config.rs:198).
    disabled_limited = native.inspect_sync(
        {
            **base_input,
            "controller": apply_network_toml_mitm({"enabled": False, "mode": "limited"}),
        }
    )
    assert disabled_limited["enabled"] is False
