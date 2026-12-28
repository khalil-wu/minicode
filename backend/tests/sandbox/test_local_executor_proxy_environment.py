"""Batch 34 parity tests wiring managed proxy env scrubbing into real callers.

Covers:
1. ``backend/workspace/executor_local.py``:
   - ``_MANAGED_PROXY_ENV_KEYS`` covers ``PROXY_ENV_KEYS`` plus legacy
     ``CODEX_PROXY_ACTIVE`` and ``MINICODE_PROXY_ACTIVE``.
   - ``_parse_captured_snapshot_bytes`` triggers ``strip_managed_proxy_env`` for
     both ``CODEX_NETWORK_PROXY_ACTIVE`` and legacy ``CODEX_PROXY_ACTIVE`` /
     ``MINICODE_PROXY_ACTIVE`` (even though legacy markers are also non-inheritable).
   - Managed ``AWS_CA_BUNDLE`` / ``SSL_CERT_FILE`` and unchanged brokered dummy
     marker vars are stripped while custom non-managed CAs, tampered vars, and
     custom ``GIT_SSH_COMMAND`` are preserved.
   - ``_apply_credential_masking_to_snapshot`` skips managed proxy keys and
     managed ``AWS_CA_BUNDLE`` from exported brokered replay lines while keeping
     custom non-managed ``AWS_CA_BUNDLE``.
2. ``backend/sandbox/windows_native.py``:
   - ``_OFFLINE_SCRUB_ENV_KEYS`` covers ``PROXY_ENV_KEYS`` (case-insensitive) plus
     ``CODEX_WINDOWS_SANDBOX_PROXY_PORTS`` and ``MINICODE_WINDOWS_SANDBOX_PROXY_PORTS``.
   - ``scrub_offline_proxy_env`` invokes ``strip_managed_proxy_env`` and scrubs
     managed ``AWS_CA_BUNDLE``, brokered dummy vars, new upstream proxy keys
     (attribution / broker-active / brokered-credentials), and port markers while
     preserving custom non-managed CAs and without mutating the input mapping.
3. ``backend/tools/shell_snapshot.py``:
   - ``is_excluded_snapshot_env_key`` excludes ``PROXY_ENV_KEYS``,
     ``AWS_SECURITY_TOKEN``, and value-matched managed CA / macOS ``GIT_SSH_COMMAND``,
     while keeping bare or custom non-managed ``AWS_CA_BUNDLE``.
   - ``aws_sigv4_snapshot_env_keys`` mirrors ``codex-rs/network-proxy/src/aws_sigv4.rs:266-277``.
   - ``_format_snapshot_content`` strips managed ``AWS_CA_BUNDLE``, brokered dummy
     markers, and AWS SigV4 snapshot keys when triggered, while preserving custom CAs.
4. Live ``CredentialMaskingHttpProxy`` active ephemeral ``AWS_CA_BUNDLE`` lifecycle
   exercised across all 3 callers.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys
import warnings

import pytest

from backend.network import credential_broker as cb
from backend.network.credential_broker import (
    AWS_CA_BUNDLE_ENV_KEY,
    BROKERED_CREDENTIALS_ENV_KEY,
    CREDENTIAL_BROKER_ACTIVE_ENV_KEY,
    CODEX_PROXY_GIT_SSH_COMMAND_MARKER,
    GIT_SSH_COMMAND_ENV_KEY,
    PROXY_ACTIVE_ENV_KEY,
    PROXY_ATTRIBUTION_TOKEN_ENV_KEY,
    PROXY_ENV_KEYS,
    WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY,
    CredentialBroker,
    CredentialMaskingHttpProxy,
    CredentialRule,
    is_managed_proxy_env_var,
)
from backend.sandbox import windows_native
from backend.tools import shell_snapshot
from backend.workspace import executor_local


def _write_managed_bundle(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str = "managed") -> Path:
    codex_home = tmp_path / f"codex-home-{name}"
    proxy_dir = codex_home / "proxy"
    proxy_dir.mkdir(parents=True, exist_ok=True)
    pem_bytes = (
        b"-----BEGIN CERTIFICATE-----\n"
        b"MIIBTEST\n"
        b"-----END CERTIFICATE-----\n"
    )
    digest = hashlib.sha256(pem_bytes).hexdigest()
    bundle_path = proxy_dir / f"ca-bundle-{digest}.pem"
    bundle_path.write_bytes(pem_bytes)
    monkeypatch.setenv("CODEX_HOME", str(codex_home))
    return bundle_path


def _write_custom_ca(tmp_path: Path, name: str = "custom-ca.pem") -> Path:
    ca_path = tmp_path / name
    ca_path.write_bytes(
        b"-----BEGIN CERTIFICATE-----\n"
        b"MIIBCUSTOM\n"
        b"-----END CERTIFICATE-----\n"
    )
    return ca_path


def _encode_capture_bytes(env_map: dict[str, str], state: str = "alias ll='ls -l'\n") -> bytes:
    env_payload = b"".join(
        f"{k}={v}".encode("utf-8") + b"\0" for k, v in env_map.items()
    )
    return (
        f"\0{executor_local.SNAPSHOT_SOURCE_MARKER}\0" "1\0"
        f"\0{executor_local.SNAPSHOT_ENV_SECTION_MARKER}\0"
    ).encode("ascii") + env_payload + (
        f"\0{executor_local.SNAPSHOT_STATE_SECTION_MARKER}\0"
    ).encode("ascii") + state.encode("utf-8")


def _encode_shell_snapshot_raw(env_map: dict[str, str], tail: str = "alias gs='git status'\n") -> bytes:
    env_payload = b"\0".join(
        f"{k}={v}".encode("utf-8") for k, v in env_map.items()
    )
    return (
        f"\n{shell_snapshot._ENV_BEGIN}\n".encode("ascii")
        + env_payload
        + f"\n{shell_snapshot._ENV_END}\n".encode("ascii")
        + f"{shell_snapshot._READONLY_BEGIN}\n\n{shell_snapshot._READONLY_END}\n".encode("ascii")
        + tail.encode("utf-8")
    )


def _parse_exported_env(snapshot_text: str) -> dict[str, str]:
    import shlex

    exported: dict[str, str] = {}
    for line in snapshot_text.splitlines():
        if not line.startswith("export "):
            continue
        rest = line[len("export ") :]
        key, raw_val = rest.split("=", 1)
        tokens = shlex.split(raw_val)
        exported[key] = tokens[0] if tokens else ""
    return exported


# ---------------------------------------------------------------------------
# 1. backend/workspace/executor_local.py
# ---------------------------------------------------------------------------


def test_executor_local_managed_proxy_keys_include_upstream_and_legacy():
    assert set(PROXY_ENV_KEYS).issubset(executor_local._MANAGED_PROXY_ENV_KEYS)
    assert "CODEX_PROXY_ACTIVE" in executor_local._MANAGED_PROXY_ENV_KEYS
    assert "MINICODE_PROXY_ACTIVE" in executor_local._MANAGED_PROXY_ENV_KEYS
    assert "CODEX_PROXY_ACTIVE" in executor_local._LEGACY_PROXY_ACTIVE_ENV_KEYS
    assert "MINICODE_PROXY_ACTIVE" in executor_local._LEGACY_PROXY_ACTIVE_ENV_KEYS


@pytest.mark.parametrize(
    "active_marker",
    [PROXY_ACTIVE_ENV_KEY, "CODEX_PROXY_ACTIVE", "MINICODE_PROXY_ACTIVE"],
)
def test_executor_local_parse_snapshot_strips_managed_env_for_active_markers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, active_marker: str
):
    managed_bundle = _write_managed_bundle(tmp_path, monkeypatch, name=active_marker)
    custom_ca = _write_custom_ca(tmp_path, f"custom-{active_marker}.pem")
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(cb.sys, "platform", "darwin")

    marked_git_ssh = f"{CODEX_PROXY_GIT_SSH_COMMAND_MARKER}ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:1080 %h %p'"
    raw_env = {
        "KEEP_ME": "hello",
        "PWD": "/tmp/should-drop",
        "CODEX_THREAD_ID": "t-123",
        active_marker: "1",
        CREDENTIAL_BROKER_ACTIVE_ENV_KEY: "1",
        PROXY_ATTRIBUTION_TOKEN_ENV_KEY: "attr-token",
        BROKERED_CREDENTIALS_ENV_KEY: json.dumps(
            [
                ["MY_BROKERED_TOKEN", "dummy-unchanged"],
                ["MY_TAMPERED_TOKEN", "dummy-original"],
            ]
        ),
        "MY_BROKERED_TOKEN": "dummy-unchanged",
        "MY_TAMPERED_TOKEN": "user-modified",
        "HTTP_PROXY": "http://127.0.0.1:8080",
        "https_proxy": "http://127.0.0.1:8080",
        "WS_PROXY": "http://127.0.0.1:8080",
        "NPM_CONFIG_PROXY": "http://127.0.0.1:8080",
        "ELECTRON_GET_USE_PROXY": "true",
        "NODE_USE_ENV_PROXY": "1",
        AWS_CA_BUNDLE_ENV_KEY: str(managed_bundle),
        "SSL_CERT_FILE": str(custom_ca),
        GIT_SSH_COMMAND_ENV_KEY: marked_git_ssh,
    }
    file_source, parsed_env, _state = executor_local._parse_captured_snapshot_bytes(
        _encode_capture_bytes(raw_env)
    )
    assert file_source is True
    assert parsed_env == {
        "KEEP_ME": "hello",
        "MY_TAMPERED_TOKEN": "user-modified",
        "SSL_CERT_FILE": str(custom_ca),
    }


def test_executor_local_parse_snapshot_preserves_custom_aws_ca_and_without_marker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    _write_managed_bundle(tmp_path, monkeypatch, name="unused")
    custom_ca = _write_custom_ca(tmp_path, "corp-aws-ca.pem")
    custom_ssh = "ssh -i /opt/key"
    monkeypatch.setattr(cb.sys, "platform", "darwin")

    # With active marker: custom non-managed AWS_CA_BUNDLE and custom GIT_SSH_COMMAND stay.
    raw_active = {
        "KEEP": "1",
        PROXY_ACTIVE_ENV_KEY: "1",
        "HTTP_PROXY": "http://127.0.0.1:8080",
        AWS_CA_BUNDLE_ENV_KEY: str(custom_ca),
        GIT_SSH_COMMAND_ENV_KEY: custom_ssh,
    }
    _, parsed_active, _ = executor_local._parse_captured_snapshot_bytes(
        _encode_capture_bytes(raw_active)
    )
    assert parsed_active == {
        "KEEP": "1",
        AWS_CA_BUNDLE_ENV_KEY: str(custom_ca),
        GIT_SSH_COMMAND_ENV_KEY: custom_ssh,
    }

    # Without active marker: user HTTP_PROXY and custom AWS_CA_BUNDLE remain untouched.
    raw_inactive = {
        "KEEP": "2",
        "HTTP_PROXY": "http://corp-proxy:3128",
        AWS_CA_BUNDLE_ENV_KEY: str(custom_ca),
    }
    _, parsed_inactive, _ = executor_local._parse_captured_snapshot_bytes(
        _encode_capture_bytes(raw_inactive)
    )
    assert parsed_inactive == raw_inactive


def test_executor_local_apply_credential_masking_skips_managed_proxy_and_ca(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    managed_bundle = _write_managed_bundle(tmp_path, monkeypatch, name="mask")
    custom_ca = _write_custom_ca(tmp_path, "mask-custom.pem")

    class _FakeBroker:
        def brokered_env_keys(self, _env):
            return [
                "REAL_API_KEY",
                "CODEX_PROXY_ACTIVE",
                "MINICODE_PROXY_ACTIVE",
                PROXY_ATTRIBUTION_TOKEN_ENV_KEY,
                "NPM_CONFIG_PROXY",
                AWS_CA_BUNDLE_ENV_KEY,
                "SSL_CERT_FILE",
            ]

    base_snapshot = executor_local._ShellSnapshot(
        prewarmed=False,
        state="",
        file_source=False,
        environment={
            "REAL_API_KEY": "masked-dummy",
            "CODEX_PROXY_ACTIVE": "1",
            "MINICODE_PROXY_ACTIVE": "1",
            PROXY_ATTRIBUTION_TOKEN_ENV_KEY: "attr",
            "NPM_CONFIG_PROXY": "http://127.0.0.1:8080",
            AWS_CA_BUNDLE_ENV_KEY: str(managed_bundle),
            "SSL_CERT_FILE": str(custom_ca),
        },
    )
    masked = executor_local._apply_credential_masking_to_snapshot(
        base_snapshot,
        credential_broker=_FakeBroker(),
        configured_env={},
    )
    # Real credential and custom non-managed SSL_CERT_FILE are exported;
    # managed proxy keys, legacy markers, and managed AWS_CA_BUNDLE are skipped.
    assert "export REAL_API_KEY=" in masked.state
    assert "export SSL_CERT_FILE=" in masked.state
    assert AWS_CA_BUNDLE_ENV_KEY not in masked.state
    assert "CODEX_PROXY_ACTIVE" not in masked.state
    assert "MINICODE_PROXY_ACTIVE" not in masked.state
    assert PROXY_ATTRIBUTION_TOKEN_ENV_KEY not in masked.state
    assert "NPM_CONFIG_PROXY" not in masked.state


# ---------------------------------------------------------------------------
# 2. backend/sandbox/windows_native.py
# ---------------------------------------------------------------------------


def test_windows_native_offline_scrub_keys_cover_upstream_and_legacy_ports():
    for key in PROXY_ENV_KEYS:
        assert key.upper() in windows_native._OFFLINE_SCRUB_ENV_KEYS, key
    assert WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY in windows_native._OFFLINE_SCRUB_ENV_KEYS
    assert "MINICODE_WINDOWS_SANDBOX_PROXY_PORTS" in windows_native._OFFLINE_SCRUB_ENV_KEYS
    assert CREDENTIAL_BROKER_ACTIVE_ENV_KEY in windows_native._OFFLINE_SCRUB_ENV_KEYS
    assert BROKERED_CREDENTIALS_ENV_KEY in windows_native._OFFLINE_SCRUB_ENV_KEYS
    assert PROXY_ATTRIBUTION_TOKEN_ENV_KEY in windows_native._OFFLINE_SCRUB_ENV_KEYS


def test_windows_native_scrub_offline_proxy_env_strips_managed_ca_and_dummies(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    managed_bundle = _write_managed_bundle(tmp_path, monkeypatch, name="win")
    custom_ca = _write_custom_ca(tmp_path, "win-custom.pem")
    monkeypatch.setattr(cb.sys, "platform", "darwin")
    marked_git_ssh = f"{CODEX_PROXY_GIT_SSH_COMMAND_MARKER}ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:1080 %h %p'"

    original_env = {
        "PATH": "C:\\Windows\\System32",
        "KEEP": "ok",
        "Https_Proxy": "http://127.0.0.1:8080",
        "ws_proxy": "http://127.0.0.1:8080",
        CREDENTIAL_BROKER_ACTIVE_ENV_KEY: "1",
        PROXY_ATTRIBUTION_TOKEN_ENV_KEY: "attr-win",
        BROKERED_CREDENTIALS_ENV_KEY: json.dumps(
            [
                ["WIN_DUMMY", "dummy-win-val"],
                ["WIN_MODIFIED", "dummy-old"],
            ]
        ),
        "WIN_DUMMY": "dummy-win-val",
        "WIN_MODIFIED": "real-override",
        WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY: "3128,1080",
        "MINICODE_WINDOWS_SANDBOX_PROXY_PORTS": "3128,1080",
        "aws_ca_bundle": str(managed_bundle),
        "SSL_CERT_FILE": str(custom_ca),
        GIT_SSH_COMMAND_ENV_KEY: marked_git_ssh,
    }
    snapshot_before = dict(original_env)
    cleaned = windows_native.scrub_offline_proxy_env(original_env)
    assert original_env == snapshot_before
    assert cleaned == {
        "PATH": "C:\\Windows\\System32",
        "KEEP": "ok",
        "WIN_MODIFIED": "real-override",
        "SSL_CERT_FILE": str(custom_ca),
    }


def test_windows_native_scrub_offline_proxy_env_preserves_custom_aws_ca_and_ssh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    custom_ca = _write_custom_ca(tmp_path, "win-corp-aws.pem")
    monkeypatch.setattr(cb.sys, "platform", "win32")
    env = {
        "PATH": "C:\\Windows\\System32",
        AWS_CA_BUNDLE_ENV_KEY: str(custom_ca),
        GIT_SSH_COMMAND_ENV_KEY: f"{CODEX_PROXY_GIT_SSH_COMMAND_MARKER}ssh custom",
        "MINICODE_WINDOWS_SANDBOX_PROXY_PORTS": "8080",
    }
    cleaned = windows_native.scrub_offline_proxy_env(env)
    # On win32, GIT_SSH_COMMAND marker is macOS-only, custom AWS_CA_BUNDLE stays,
    # and MINICODE_WINDOWS_SANDBOX_PROXY_PORTS is scrubbed.
    assert cleaned == {
        "PATH": "C:\\Windows\\System32",
        AWS_CA_BUNDLE_ENV_KEY: str(custom_ca),
        GIT_SSH_COMMAND_ENV_KEY: f"{CODEX_PROXY_GIT_SSH_COMMAND_MARKER}ssh custom",
    }


# ---------------------------------------------------------------------------
# 3. backend/tools/shell_snapshot.py
# ---------------------------------------------------------------------------


def test_shell_snapshot_exclusion_predicate_and_aws_sigv4_keys(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    managed_bundle = _write_managed_bundle(tmp_path, monkeypatch, name="snap")
    custom_ca = _write_custom_ca(tmp_path, "snap-custom.pem")
    monkeypatch.setattr(cb.sys, "platform", "darwin")

    for key in PROXY_ENV_KEYS:
        assert shell_snapshot.is_excluded_snapshot_env_key(key) is True, key
        assert shell_snapshot.is_excluded_snapshot_env_key(key.lower()) is True, key

    assert shell_snapshot.is_excluded_snapshot_env_key("AWS_SECURITY_TOKEN") is True
    assert shell_snapshot.is_excluded_snapshot_env_key(AWS_CA_BUNDLE_ENV_KEY) is False
    assert shell_snapshot.is_excluded_snapshot_env_key(AWS_CA_BUNDLE_ENV_KEY, str(custom_ca)) is False
    assert shell_snapshot.is_excluded_snapshot_env_key(AWS_CA_BUNDLE_ENV_KEY, str(managed_bundle)) is True
    assert shell_snapshot.is_excluded_snapshot_env_key("SSL_CERT_FILE", str(custom_ca)) is False
    assert shell_snapshot.is_excluded_snapshot_env_key("SSL_CERT_FILE", str(managed_bundle)) is True
    assert (
        shell_snapshot.is_excluded_snapshot_env_key(
            GIT_SSH_COMMAND_ENV_KEY,
            f"{CODEX_PROXY_GIT_SSH_COMMAND_MARKER}ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:1080 %h %p'",
        )
        is True
    )
    assert shell_snapshot.is_excluded_snapshot_env_key(GIT_SSH_COMMAND_ENV_KEY, "ssh -F /dev/null") is False

    expected_aws = (
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "AWS_SECURITY_TOKEN",
        AWS_CA_BUNDLE_ENV_KEY,
    )
    assert shell_snapshot.aws_sigv4_snapshot_env_keys({AWS_CA_BUNDLE_ENV_KEY: str(custom_ca)}) is None
    assert (
        shell_snapshot.aws_sigv4_snapshot_env_keys({"AWS_SECRET_ACCESS_KEY": "codex-local-aws-secret"})
        == expected_aws
    )
    assert (
        shell_snapshot.aws_sigv4_snapshot_env_keys({AWS_CA_BUNDLE_ENV_KEY: str(managed_bundle)})
        == expected_aws
    )


def test_shell_snapshot_format_strips_managed_ca_dummies_and_aws_sigv4(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    managed_bundle = _write_managed_bundle(tmp_path, monkeypatch, name="fmt")
    custom_ca = _write_custom_ca(tmp_path, "fmt-custom.pem")
    monkeypatch.setattr(cb.sys, "platform", "darwin")

    # Case A: managed AWS_CA_BUNDLE + brokered dummy + proxy keys stripped; custom SSL_CERT_FILE kept.
    env_managed = {
        "APP_MODE": "dev",
        "HTTP_PROXY": "http://127.0.0.1:8080",
        "npm_config_proxy": "http://127.0.0.1:8080",
        PROXY_ATTRIBUTION_TOKEN_ENV_KEY: "attr-snap",
        BROKERED_CREDENTIALS_ENV_KEY: json.dumps(
            [
                ["SNAP_DUMMY", "dummy-snap-val"],
                ["SNAP_TAMPERED", "dummy-old"],
            ]
        ),
        "SNAP_DUMMY": "dummy-snap-val",
        "SNAP_TAMPERED": "real-override",
        AWS_CA_BUNDLE_ENV_KEY: str(managed_bundle),
        "AWS_SECURITY_TOKEN": "sec-token",
        "SSL_CERT_FILE": str(custom_ca),
        GIT_SSH_COMMAND_ENV_KEY: f"{CODEX_PROXY_GIT_SSH_COMMAND_MARKER}ssh -o ProxyCommand='nc -X 5 -x 127.0.0.1:1080 %h %p'",
    }
    exported_a = _parse_exported_env(
        shell_snapshot._format_snapshot_content(_encode_shell_snapshot_raw(env_managed), shell_kind="bash")
    )
    assert exported_a == {
        "APP_MODE": "dev",
        "SNAP_TAMPERED": "real-override",
        "SSL_CERT_FILE": str(custom_ca),
    }

    # Case B: custom non-managed AWS_CA_BUNDLE preserved when no DUMMY_SECRET.
    env_custom = {
        "APP_MODE": "prod",
        AWS_CA_BUNDLE_ENV_KEY: str(custom_ca),
        GIT_SSH_COMMAND_ENV_KEY: "ssh -i /custom/id",
    }
    exported_b = _parse_exported_env(
        shell_snapshot._format_snapshot_content(_encode_shell_snapshot_raw(env_custom), shell_kind="bash")
    )
    assert exported_b == env_custom

    # Case C: AWS_SECRET_ACCESS_KEY == DUMMY_SECRET forces all 5 aws_sigv4 snapshot keys out,
    # including a non-managed AWS_CA_BUNDLE path.
    env_dummy_aws = {
        "APP_MODE": "aws-brokered",
        "AWS_ACCESS_KEY_ID": "AKIAPLACEHOLDER",
        "AWS_SECRET_ACCESS_KEY": "codex-local-aws-secret",
        "AWS_SESSION_TOKEN": "codex-local-aws-token",
        "AWS_SECURITY_TOKEN": "legacy-tok",
        AWS_CA_BUNDLE_ENV_KEY: str(custom_ca),
    }
    exported_c = _parse_exported_env(
        shell_snapshot._format_snapshot_content(_encode_shell_snapshot_raw(env_dummy_aws), shell_kind="bash")
    )
    assert exported_c == {"APP_MODE": "aws-brokered"}


# ---------------------------------------------------------------------------
# 4. Live CredentialMaskingHttpProxy AWS_CA_BUNDLE across all 3 callers
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_live_proxy_ephemeral_aws_ca_bundle_stripped_by_all_three_callers(
    tmp_path: Path,
):
    custom_ca = _write_custom_ca(tmp_path, "live-custom.pem")
    broker = CredentialBroker(
        [
            CredentialRule(
                env_var="GITHUB_TOKEN",
                secret_value="ghp_real_secret_batch34_0123456789",
                allowed_hosts=("api.github.com",),
            )
        ]
    )
    proxy = CredentialMaskingHttpProxy(broker, enable_https_mitm=True)
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", ResourceWarning)
        await proxy.start()
        try:
            ca_path = proxy.ca_cert_path
            assert ca_path
            assert is_managed_proxy_env_var(AWS_CA_BUNDLE_ENV_KEY, ca_path) is True

            # Caller 1: executor_local._parse_captured_snapshot_bytes
            _, exec_env, _ = executor_local._parse_captured_snapshot_bytes(
                _encode_capture_bytes(
                    {
                        "KEEP": "1",
                        PROXY_ACTIVE_ENV_KEY: "1",
                        AWS_CA_BUNDLE_ENV_KEY: ca_path,
                        "SSL_CERT_FILE": str(custom_ca),
                    }
                )
            )
            assert exec_env == {"KEEP": "1", "SSL_CERT_FILE": str(custom_ca)}

            # Caller 2: windows_native.scrub_offline_proxy_env
            win_env = windows_native.scrub_offline_proxy_env(
                {
                    "KEEP": "2",
                    AWS_CA_BUNDLE_ENV_KEY: ca_path,
                    "SSL_CERT_FILE": str(custom_ca),
                }
            )
            assert win_env == {"KEEP": "2", "SSL_CERT_FILE": str(custom_ca)}

            # Caller 3: shell_snapshot._format_snapshot_content
            snap_env = _parse_exported_env(
                shell_snapshot._format_snapshot_content(
                    _encode_shell_snapshot_raw(
                        {
                            "KEEP": "3",
                            AWS_CA_BUNDLE_ENV_KEY: ca_path,
                            "SSL_CERT_FILE": str(custom_ca),
                        }
                    ),
                    shell_kind="bash",
                )
            )
            assert snap_env == {"KEEP": "3", "SSL_CERT_FILE": str(custom_ca)}
        finally:
            await proxy.aclose()
        assert is_managed_proxy_env_var(AWS_CA_BUNDLE_ENV_KEY, ca_path) is False
    resource_warnings = [w for w in caught if issubclass(w.category, ResourceWarning)]
    assert resource_warnings == []
