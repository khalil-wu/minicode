"""Outbound credential masking broker and host-allowlisted HTTP proxy."""

from __future__ import annotations

import asyncio
import atexit
import base64
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import datetime
import hashlib
import ipaddress
import json
import logging
import os
import re
import secrets
import socket
import ssl
import sys
import tempfile
import threading
from typing import Any
from urllib.parse import urlsplit

import httpx

_DEFAULT_AUTH_HEADERS: tuple[str, ...] = (
    "authorization",
    "x-api-key",
    "api-key",
    "proxy-authorization",
)

# Canonical per-credential provider host bindings so secrets from one provider
# can never be injected into another allowlisted domain.
_BUILTIN_CREDENTIAL_HOSTS: dict[str, tuple[str, ...]] = {
    "GITHUB_TOKEN": ("api.github.com", "github.com", "uploads.github.com"),
    "GH_TOKEN": ("api.github.com", "github.com", "uploads.github.com"),
    "OPENAI_API_KEY": ("api.openai.com",),
    "ANTHROPIC_API_KEY": ("api.anthropic.com",),
    "NPM_TOKEN": ("registry.npmjs.org",),
}

_ALLOWED_CONNECT_PORTS: frozenset[int] = frozenset({443})
_logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class CredentialRule:
    env_var: str
    secret_value: str
    allowed_hosts: tuple[str, ...]
    header_names: tuple[str, ...] = _DEFAULT_AUTH_HEADERS
    require_https: bool = True


def _normalize_host(raw: str) -> str:
    host = str(raw or "").strip().lower().rstrip(".")
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    return host


def _is_ip_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def _is_forbidden_ip_address(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        if _is_forbidden_ip_address(ip_obj.ipv4_mapped):
            return True
    return bool(
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
        or not ip_obj.is_global
    )


def _is_forbidden_hostname(host: str) -> bool:
    norm = _normalize_host(host)
    if not norm:
        return True
    if norm == "localhost" or norm.endswith(".localhost") or norm.endswith(".local"):
        return True
    if _is_ip_literal(norm):
        return True
    return False


def _extract_validated_ip_from_addrinfos(infos: Sequence[Any]) -> tuple[str | None, str]:
    if not infos:
        return None, "dns_resolution_failed"
    first_valid_ip: str | None = None
    for info in infos:
        sockaddr = info[4]
        if not sockaddr:
            continue
        raw_ip = str(sockaddr[0]).split("%", 1)[0]
        try:
            ip_obj = ipaddress.ip_address(raw_ip)
        except ValueError:
            return None, "dns_resolved_private_ip"
        if _is_forbidden_ip_address(ip_obj):
            return None, "dns_resolved_private_ip"
        if first_valid_ip is None:
            first_valid_ip = str(ip_obj)
    if first_valid_ip is None:
        return None, "dns_resolution_failed"
    return first_valid_ip, ""


def _dns_resolves_to_forbidden_ip(host: str, port: int = 443) -> bool:
    """Synchronous fail-closed DNS SSRF check (legacy helper)."""
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError:
        return True
    pinned_ip, _reason = _extract_validated_ip_from_addrinfos(infos)
    return pinned_ip is None


async def _resolve_and_validate_pinned_ip(host: str, port: int = 443) -> tuple[str | None, str]:
    """Async fail-closed DNS resolution that rejects private/local IPs and returns a pinned IP."""
    loop = asyncio.get_running_loop()
    try:
        infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError:
        return None, "dns_resolution_failed"
    return _extract_validated_ip_from_addrinfos(infos)


def _pattern_subset_match(candidate: str, policy_patterns: Sequence[str]) -> bool:
    """Return True if candidate host or wildcard is allowed by `policy_patterns`."""
    norm = _normalize_host(candidate)
    if not norm or _is_forbidden_hostname(norm):
        return False
    if norm.startswith("*."):
        suffix = norm[2:]
        for raw_p in policy_patterns:
            p = _normalize_host(raw_p)
            if p == norm:
                return True
            if p.startswith("*.") and suffix.endswith(f".{p[2:]}"):
                return True
        return False
    return host_matches_allowlist(norm, policy_patterns)


def _intersect_allowed_hosts(
    canonical_hosts: Sequence[str],
    policy_allowed_hosts: Sequence[str],
) -> tuple[str, ...]:
    """Intersect per-credential canonical hosts with active policy allowlist."""
    norm_canonical = tuple(dict.fromkeys(_normalize_host(h) for h in canonical_hosts if _normalize_host(h)))
    norm_policy = tuple(dict.fromkeys(_normalize_host(h) for h in policy_allowed_hosts if _normalize_host(h)))
    if not norm_policy:
        return norm_canonical
    matched = [h for h in norm_canonical if _pattern_subset_match(h, norm_policy)]
    return tuple(matched)


def host_matches_allowlist(host: str, allowed_hosts: Sequence[str]) -> bool:
    """Return True only when `host` matches an exact or wildcard domain entry."""
    norm_host = _normalize_host(host)
    if not norm_host or _is_forbidden_hostname(norm_host):
        return False
    for raw_pattern in allowed_hosts:
        pattern = _normalize_host(raw_pattern)
        if not pattern:
            continue
        if pattern.startswith("*."):
            suffix = pattern[2:]
            if suffix and norm_host.endswith(f".{suffix}") and len(norm_host) > len(suffix) + 1:
                return True
        elif norm_host == pattern:
            return True
    return False


class CredentialBroker:
    """Substitutes dummy tokens into child environments and injects real secrets only on allowlisted outbound hosts."""

    def __init__(self, rules: Sequence[CredentialRule] = ()) -> None:
        self._rules: list[CredentialRule] = []
        self._dummy_to_rule: dict[str, CredentialRule] = {}
        self._env_to_dummy: dict[str, str] = {}
        for rule in rules:
            if not rule.env_var or not rule.secret_value:
                continue
            dummy = f"minicode_cred_{secrets.token_hex(12)}"
            norm_rule = CredentialRule(
                env_var=rule.env_var,
                secret_value=rule.secret_value,
                allowed_hosts=tuple(_normalize_host(h) for h in rule.allowed_hosts if _normalize_host(h)),
                header_names=tuple(h.lower() for h in rule.header_names if h.strip()),
                require_https=bool(rule.require_https),
            )
            self._rules.append(norm_rule)
            self._dummy_to_rule[dummy] = norm_rule
            self._env_to_rule = getattr(self, "_env_to_rule", {})
            self._env_to_rule[rule.env_var] = norm_rule
            self._env_to_dummy[rule.env_var] = dummy

    @property
    def dummy_tokens(self) -> dict[str, str]:
        return dict(self._env_to_dummy)

    @property
    def all_allowed_hosts(self) -> tuple[str, ...]:
        hosts: list[str] = []
        seen: set[str] = set()
        for rule in self._rules:
            for h in rule.allowed_hosts:
                if h and h not in seen:
                    seen.add(h)
                    hosts.append(h)
        return tuple(hosts)

    @property
    def signature(self) -> tuple[tuple[str, str, tuple[str, ...], bool], ...]:
        return tuple(
            (r.env_var, r.secret_value, r.allowed_hosts, r.require_https)
            for r in self._rules
        )

    def has_rules_for_host(self, host: str) -> bool:
        norm_host = _normalize_host(host)
        if not norm_host or _is_forbidden_hostname(norm_host):
            return False
        return any(host_matches_allowlist(norm_host, rule.allowed_hosts) for rule in self._rules)

    def mask_environment(self, env: Mapping[str, str]) -> dict[str, str]:
        masked = dict(env)
        for env_var, dummy in self._env_to_dummy.items():
            if env_var in masked and masked[env_var]:
                masked[env_var] = dummy
        return masked

    def inject_outbound_headers(
        self,
        url: str,
        headers: Mapping[str, str],
    ) -> tuple[dict[str, str], list[dict[str, Any]]]:
        parsed = urlsplit(str(url or ""))
        scheme = parsed.scheme.lower()
        host = _normalize_host(parsed.hostname or "")
        try:
            port = parsed.port
        except ValueError:
            port = -1
        out_headers: dict[str, str] = {}
        events: list[dict[str, Any]] = []

        for key, value in headers.items():
            lower_key = key.lower()
            cur_val = str(value)
            matched_dummies = [dummy for dummy in self._dummy_to_rule if dummy in cur_val]
            if not matched_dummies:
                out_headers[key] = cur_val
                continue

            blocked_reason: str | None = None
            new_val = cur_val
            for dummy in matched_dummies:
                rule = self._dummy_to_rule[dummy]
                if rule.header_names and lower_key not in rule.header_names:
                    blocked_reason = "disallowed_header"
                    events.append(
                        {
                            "action": "blocked",
                            "env_var": rule.env_var,
                            "host": host,
                            "header": lower_key,
                            "reason": blocked_reason,
                        }
                    )
                    continue
                if rule.require_https and (scheme != "https" or port not in (None, 443)):
                    blocked_reason = "https_required"
                    events.append(
                        {
                            "action": "blocked",
                            "env_var": rule.env_var,
                            "host": host,
                            "header": lower_key,
                            "reason": blocked_reason,
                        }
                    )
                    continue
                if not host_matches_allowlist(host, rule.allowed_hosts):
                    blocked_reason = "host_not_allowlisted"
                    events.append(
                        {
                            "action": "blocked",
                            "env_var": rule.env_var,
                            "host": host,
                            "header": lower_key,
                            "reason": blocked_reason,
                        }
                    )
                    continue

                new_val = new_val.replace(dummy, rule.secret_value)
                events.append(
                    {
                        "action": "injected",
                        "env_var": rule.env_var,
                        "host": host,
                        "header": lower_key,
                    }
                )

            if blocked_reason is not None and any(d in new_val for d in matched_dummies):
                # Strip un-authorized dummy placeholders rather than leaking or forwarding them.
                continue
            out_headers[key] = new_val

        return out_headers, events

    def scrub_text(self, text: str) -> str:
        if not text:
            return text
        cleaned = text
        for rule in sorted(self._rules, key=lambda item: len(item.secret_value), reverse=True):
            if rule.secret_value in cleaned:
                cleaned = cleaned.replace(rule.secret_value, f"[REDACTED:{rule.env_var}]")
        return cleaned


_MAX_HTTP_BODY_BYTES = 32 * 1024 * 1024
_HOP_BY_HOP_HEADERS: frozenset[str] = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    }
)


_MAX_CA_FILE_BYTES = 16 * 1024 * 1024
_PEM_CERT_BLOCK_RE = re.compile(
    rb"-----BEGIN (TRUSTED )?CERTIFICATE-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END (TRUSTED )?CERTIFICATE-----"
)
_SSL_CERT_DIR_ENV_KEY = "SSL_CERT_DIR"
_MANAGED_MITM_CA_DIR = "proxy"
_MANAGED_MITM_EXTERNAL_CA_DIR = "external"
_MANAGED_MITM_CA_TRUST_BUNDLE_PREFIX = "ca-bundle"
_EPHEMERAL_PROXY_CA_BUNDLE_PREFIX = "minicode-proxy-ca-"
_ACTIVE_GENERATED_TRUST_BUNDLE_PATHS: set[str] = set()
_GENERATED_TRUST_BUNDLE_LOCK = threading.Lock()


def _managed_ca_dir() -> str:
    """Match `codex-rs/network-proxy/src/certs.rs:303-307` (`find_codex_home().join("proxy")`)."""
    codex_home_env = str(os.environ.get("CODEX_HOME") or "").strip()
    if codex_home_env:
        if not os.path.isdir(codex_home_env):
            return ""
        try:
            codex_home = os.path.realpath(codex_home_env)
        except OSError:
            return ""
    else:
        home_dir = os.path.expanduser("~")
        if not home_dir or home_dir == "~":
            return ""
        codex_home = os.path.join(home_dir, ".codex")
    return os.path.join(codex_home, _MANAGED_MITM_CA_DIR)


def _is_generated_managed_ca_artifact_path(path: str, proxy_dir: str, prefix: str) -> bool:
    """Match `codex-rs/network-proxy/src/certs.rs:579-598`."""
    if not path or not proxy_dir:
        return False
    file_name = os.path.basename(path)
    expected_prefix = f"{prefix}-"
    if not file_name.startswith(expected_prefix) or not file_name.endswith(".pem"):
        return False
    expected_hash = file_name[len(expected_prefix) : -4]
    if len(expected_hash) != 64 or not all(ch in "0123456789abcdefABCDEF" for ch in expected_hash):
        return False
    try:
        parent_norm = os.path.realpath(os.path.dirname(path))
        dir_norm = os.path.realpath(proxy_dir)
    except OSError:
        parent_norm = os.path.dirname(path)
        dir_norm = proxy_dir
    if parent_norm != dir_norm:
        return False
    trust_bundle = _read_ca_file_bytes(path)
    if trust_bundle is None:
        return False
    return hashlib.sha256(trust_bundle).hexdigest() == expected_hash


def _is_generated_trust_bundle_path(path: str, proxy_dir: str) -> bool:
    """Match `codex-rs/network-proxy/src/certs.rs:575-577`."""
    return _is_generated_managed_ca_artifact_path(
        path, proxy_dir, _MANAGED_MITM_CA_TRUST_BUNDLE_PREFIX
    )


def is_managed_mitm_ca_trust_bundle_path(path: str) -> bool:
    """Return whether `path` points at a current managed MITM CA trust bundle.

    Aligned with `codex-rs/network-proxy/src/certs.rs:605-611`, plus active
    in-process ephemeral proxy CA bundle tracking.
    """
    if not path:
        return False
    try:
        resolved_path = os.path.realpath(path)
    except OSError:
        resolved_path = path
    with _GENERATED_TRUST_BUNDLE_LOCK:
        if resolved_path in _ACTIVE_GENERATED_TRUST_BUNDLE_PATHS:
            return True
    proxy_dir = _managed_ca_dir()
    if not proxy_dir:
        return False
    return _is_generated_trust_bundle_path(path, proxy_dir) or _is_generated_trust_bundle_path(
        path, os.path.join(proxy_dir, _MANAGED_MITM_EXTERNAL_CA_DIR)
    )


def _is_current_generated_trust_bundle_path(
    path: str,
    *,
    managed_ca_cert_path: str = "",
    trust_bundle_dir: str = "",
    managed_ca_pem: bytes = b"",
) -> bool:
    """Match `codex-rs/network-proxy/src/certs.rs:542-573` plus active ephemeral CA tracking."""
    if not path:
        return False
    if is_managed_mitm_ca_trust_bundle_path(path):
        return True
    if trust_bundle_dir and _is_generated_trust_bundle_path(path, trust_bundle_dir):
        return True
    proxy_dir = os.path.dirname(managed_ca_cert_path) if managed_ca_cert_path else ""
    if proxy_dir and _is_generated_trust_bundle_path(path, proxy_dir):
        return True
    file_name = os.path.basename(path)
    if (
        proxy_dir
        and file_name.startswith(_MANAGED_MITM_CA_TRUST_BUNDLE_PREFIX)
        and file_name.endswith(".pem")
    ):
        try:
            parent_norm = os.path.realpath(os.path.dirname(path))
            proxy_norm = os.path.realpath(proxy_dir)
        except OSError:
            parent_norm = os.path.dirname(path)
            proxy_norm = proxy_dir
        if parent_norm == proxy_norm:
            trust_bundle = _read_ca_file_bytes(path)
            ca_bytes = managed_ca_pem or (
                _read_ca_file_bytes(managed_ca_cert_path) if managed_ca_cert_path else None
            )
            if trust_bundle and ca_bytes and ca_bytes in trust_bundle:
                return True
    effective_bundle_dir = trust_bundle_dir or tempfile.gettempdir()
    if (
        managed_ca_pem
        and effective_bundle_dir
        and file_name.startswith(_EPHEMERAL_PROXY_CA_BUNDLE_PREFIX)
        and file_name.endswith(".pem")
    ):
        try:
            parent_norm = os.path.realpath(os.path.dirname(path))
            bundle_dir_norm = os.path.realpath(effective_bundle_dir)
        except OSError:
            parent_norm = os.path.dirname(path)
            bundle_dir_norm = effective_bundle_dir
        if parent_norm == bundle_dir_norm:
            trust_bundle = _read_ca_file_bytes(path)
            if trust_bundle and managed_ca_pem in trust_bundle:
                return True
    return False


def _der_item_length(der: bytes) -> int | None:
    """Return byte length of the first ASN.1 DER item (`certs.rs:514-534`)."""
    if len(der) < 2:
        return None
    length_octet = der[1]
    if (length_octet & 0x80) == 0:
        length = 2 + length_octet
        return length if length <= len(der) else None
    length_octets = length_octet & 0x7F
    if length_octets == 0:
        return None
    length_end = 2 + length_octets
    if length_end > len(der):
        return None
    content_length = 0
    for byte in der[2:length_end]:
        content_length = (content_length << 8) + byte
    total = length_end + content_length
    return total if total <= len(der) else None


def _extract_pem_cert_blocks(data: bytes) -> list[tuple[bytes, bytes]]:
    """Extract `(der_key, normalized_pem)` pairs from PEM bytes (`certs.rs:467-496`)."""
    blocks: list[tuple[bytes, bytes]] = []
    for match in _PEM_CERT_BLOCK_RE.finditer(data):
        is_trusted = match.group(1) is not None
        raw_b64 = b"".join(match.group(2).split())
        if not raw_b64:
            continue
        try:
            decoded = base64.b64decode(raw_b64, validate=True)
        except ValueError:
            continue
        if is_trusted:
            item_len = _der_item_length(decoded)
            if item_len is None:
                continue
            cert_der = decoded[:item_len]
        else:
            cert_der = decoded
        if not cert_der:
            continue
        norm_b64 = base64.b64encode(cert_der)
        wrapped = b"\n".join(norm_b64[i : i + 64] for i in range(0, len(norm_b64), 64))
        normalized_pem = (
            b"-----BEGIN CERTIFICATE-----\n"
            + wrapped
            + b"\n-----END CERTIFICATE-----\n"
        )
        blocks.append((cert_der, normalized_pem))
    return blocks


def _read_ca_file_bytes(path: str) -> bytes | None:
    try:
        if not path or not os.path.isfile(path):
            return None
        with open(path, "rb") as fh:
            st = os.fstat(fh.fileno())
            if st.st_size <= 0 or st.st_size > _MAX_CA_FILE_BYTES:
                return None
            return fh.read(_MAX_CA_FILE_BYTES + 1)
    except OSError:
        return None


def _read_system_ca_bundle_bytes(
    *,
    managed_ca_pem: bytes = b"",
    managed_ca_cert_path: str = "",
    trust_bundle_dir: str = "",
) -> bytes:
    """Return deduplicated PEM bytes of platform roots plus startup CA env files and dirs.

    Aligned with `codex-rs/network-proxy/src/certs.rs:274-294,415-496,542-598`:
    reads platform trust roots (`certifi` and `ssl.get_default_verify_paths()`),
    all `_CUSTOM_CA_ENV_KEYS`, and every directory listed in `SSL_CERT_DIR`,
    skipping the managed CA cert and any current generated trust bundle path,
    and deduplicating paths and certificate DER payloads with safe error handling.
    """
    managed_ca_real = ""
    if managed_ca_cert_path:
        try:
            managed_ca_real = os.path.realpath(managed_ca_cert_path)
        except OSError:
            managed_ca_real = managed_ca_cert_path
    managed_ca_ders: set[bytes] = (
        {cert_der for cert_der, _pem in _extract_pem_cert_blocks(managed_ca_pem)}
        if managed_ca_pem
        else set()
    )
    with _GENERATED_TRUST_BUNDLE_LOCK:
        active_generated_paths = set(_ACTIVE_GENERATED_TRUST_BUNDLE_PATHS)

    file_candidates: list[str] = []
    try:
        import certifi  # type: ignore[import-not-found]

        certifi_path = str(certifi.where() or "").strip()
        if certifi_path:
            file_candidates.append(certifi_path)
    except Exception:
        pass
    verify_paths = ssl.get_default_verify_paths()
    for p in (verify_paths.cafile, verify_paths.openssl_cafile):
        if p:
            file_candidates.append(str(p).strip())
    for key in _CUSTOM_CA_ENV_KEYS:
        env_ca = str(os.environ.get(key) or "").strip()
        if not env_ca:
            continue
        if managed_ca_real:
            try:
                env_real = os.path.realpath(env_ca)
            except OSError:
                env_real = env_ca
            if env_real == managed_ca_real:
                continue
        if _is_current_generated_trust_bundle_path(
            env_ca,
            managed_ca_cert_path=managed_ca_cert_path,
            trust_bundle_dir=trust_bundle_dir,
            managed_ca_pem=managed_ca_pem,
        ):
            continue
        file_candidates.append(env_ca)

    raw_cert_dir = str(os.environ.get(_SSL_CERT_DIR_ENV_KEY) or "").strip()
    if raw_cert_dir:
        seen_dirs: set[str] = set()
        for entry_dir in raw_cert_dir.split(os.pathsep):
            clean_dir = entry_dir.strip()
            if not clean_dir:
                continue
            try:
                resolved_dir = os.path.realpath(clean_dir)
            except OSError:
                resolved_dir = clean_dir
            if resolved_dir in seen_dirs:
                continue
            seen_dirs.add(resolved_dir)
            try:
                if not os.path.isdir(clean_dir):
                    continue
                entries = sorted(os.listdir(clean_dir))
            except OSError:
                continue
            for name in entries:
                candidate = os.path.join(clean_dir, name)
                if candidate:
                    file_candidates.append(candidate)

    seen_paths: set[str] = set()
    seen_certs: set[bytes] = set()
    out_chunks: list[bytes] = []
    for path in file_candidates:
        if not path:
            continue
        try:
            resolved_path = os.path.realpath(path)
        except OSError:
            resolved_path = path
        if resolved_path in active_generated_paths:
            continue
        if managed_ca_real and resolved_path == managed_ca_real:
            continue
        if _is_current_generated_trust_bundle_path(
            path,
            managed_ca_cert_path=managed_ca_cert_path,
            trust_bundle_dir=trust_bundle_dir,
            managed_ca_pem=managed_ca_pem,
        ):
            continue
        if resolved_path in seen_paths:
            continue
        seen_paths.add(resolved_path)
        data = _read_ca_file_bytes(path)
        if not data or len(data) > _MAX_CA_FILE_BYTES:
            continue
        for cert_der, normalized_pem in _extract_pem_cert_blocks(data):
            if managed_ca_ders and cert_der in managed_ca_ders:
                continue
            if cert_der in seen_certs:
                continue
            seen_certs.add(cert_der)
            out_chunks.append(normalized_pem)
    return b"".join(out_chunks)


def _build_upstream_tls_ssl_context(
    *,
    managed_ca_pem: bytes = b"",
    managed_ca_cert_path: str = "",
    trust_bundle_dir: str = "",
) -> ssl.SSLContext:
    """Build a MITM upstream TLS client context from platform + startup CAs.

    Aligned with `codex-rs/network-proxy/src/certs.rs:354-391`
    (`upstream_tls_root_store_for_cert_path`): excludes the managed/ephemeral
    MITM CA certificate and any current generated trust bundle path, and starts
    from an empty trust store so empty root sets fail closed instead of falling
    back to `SSL_CERT_FILE`.
    """
    system_pem = _read_system_ca_bundle_bytes(
        managed_ca_pem=managed_ca_pem,
        managed_ca_cert_path=managed_ca_cert_path,
        trust_bundle_dir=trust_bundle_dir,
    )
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = True
    ctx.verify_mode = ssl.CERT_REQUIRED
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    if not system_pem:
        return ctx
    try:
        ctx.load_verify_locations(cadata=system_pem.decode("ascii"))
    except ssl.SSLError:
        ignored = 0
        for _cert_der, normalized_pem in _extract_pem_cert_blocks(system_pem):
            try:
                ctx.load_verify_locations(cadata=normalized_pem.decode("ascii"))
            except ssl.SSLError:
                ignored += 1
        if ignored > 0:
            _logger.warning(
                "ignored %d invalid platform or startup root(s) for MITM upstream TLS",
                ignored,
            )
    return ctx


class _EphemeralProxyCA:
    """In-memory per-proxy ephemeral CA for TLS MITM strictly on credential-bound hosts."""

    def __init__(self) -> None:
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import ec
        from cryptography.x509.oid import NameOID

        now = datetime.datetime.now(datetime.timezone.utc)
        self._ca_key = ec.generate_private_key(ec.SECP256R1())
        subject = issuer = x509.Name(
            [
                x509.NameAttribute(NameOID.COMMON_NAME, "MiniCode Local Credential Proxy CA"),
                x509.NameAttribute(NameOID.ORGANIZATION_NAME, "MiniCode"),
            ]
        )
        self._ca_cert = (
            x509.CertificateBuilder()
            .subject_name(subject)
            .issuer_name(issuer)
            .public_key(self._ca_key.public_key())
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
            .sign(self._ca_key, hashes.SHA256())
        )
        self._ca_pem = self._ca_cert.public_bytes(serialization.Encoding.PEM)
        self._startup_env_values: dict[str, str] = {
            key: value
            for key in _CUSTOM_CA_ENV_KEYS
            if (value := os.environ.get(key))
        }
        self._host_contexts: dict[str, ssl.SSLContext] = {}
        self._lock = threading.Lock()
        self._bundle_path = self._write_bundle_file()

    def _write_bundle_file(self) -> str:
        system_pem = _read_system_ca_bundle_bytes(managed_ca_pem=self._ca_pem)
        fd, path = tempfile.mkstemp(prefix=_EPHEMERAL_PROXY_CA_BUNDLE_PREFIX, suffix=".pem")
        try:
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
            with os.fdopen(fd, "wb") as fh:
                if system_pem:
                    fh.write(system_pem)
                    if not system_pem.endswith(b"\n"):
                        fh.write(b"\n")
                fh.write(self._ca_pem)
        except Exception:
            try:
                os.unlink(path)
            except OSError:
                pass
            raise
        try:
            resolved_path = os.path.realpath(path)
        except OSError:
            resolved_path = path
        with _GENERATED_TRUST_BUNDLE_LOCK:
            _ACTIVE_GENERATED_TRUST_BUNDLE_PATHS.add(resolved_path)
        return path

    @property
    def ca_bundle_path(self) -> str:
        return self._bundle_path

    @property
    def startup_env_values(self) -> dict[str, str]:
        return dict(self._startup_env_values)

    def ssl_context_for_host(self, host: str) -> ssl.SSLContext:
        norm = _normalize_host(host)
        with self._lock:
            existing = self._host_contexts.get(norm)
            if existing is not None:
                return existing

        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import ec
        from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

        now = datetime.datetime.now(datetime.timezone.utc)
        leaf_key = ec.generate_private_key(ec.SECP256R1())
        leaf_cert = (
            x509.CertificateBuilder()
            .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, norm[:64])]))
            .issuer_name(self._ca_cert.subject)
            .public_key(leaf_key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(minutes=5))
            .not_valid_after(now + datetime.timedelta(days=1))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.SubjectAlternativeName([x509.DNSName(norm)]), critical=False)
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
            .sign(self._ca_key, hashes.SHA256())
        )
        cert_pem = leaf_cert.public_bytes(serialization.Encoding.PEM) + self._ca_pem
        key_pem = leaf_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        cert_fd, cert_path = tempfile.mkstemp(prefix="minicode-leaf-cert-", suffix=".pem")
        key_fd, key_path = tempfile.mkstemp(prefix="minicode-leaf-key-", suffix=".pem")
        try:
            for fd, path, payload in ((cert_fd, cert_path, cert_pem), (key_fd, key_path, key_pem)):
                try:
                    os.chmod(path, 0o600)
                except OSError:
                    pass
                with os.fdopen(fd, "wb") as fh:
                    fh.write(payload)
            ctx.load_cert_chain(certfile=cert_path, keyfile=key_path)
        finally:
            for path in (cert_path, key_path):
                try:
                    os.unlink(path)
                except OSError:
                    pass

        with self._lock:
            if len(self._host_contexts) >= 64:
                self._host_contexts.pop(next(iter(self._host_contexts)))
            self._host_contexts[norm] = ctx
        return ctx

    def close(self) -> None:
        with self._lock:
            self._host_contexts.clear()
            bundle = self._bundle_path
            self._bundle_path = ""
        if bundle:
            try:
                resolved_bundle = os.path.realpath(bundle)
            except OSError:
                resolved_bundle = bundle
            with _GENERATED_TRUST_BUNDLE_LOCK:
                _ACTIVE_GENERATED_TRUST_BUNDLE_PATHS.discard(resolved_bundle)
            try:
                os.unlink(bundle)
            except OSError:
                pass


async def _read_chunked_body(reader: asyncio.StreamReader, *, timeout: float = 15.0) -> bytes:
    chunks = bytearray()
    while True:
        size_line = await asyncio.wait_for(reader.readline(), timeout=timeout)
        if not size_line:
            break
        size_token = size_line.split(b";", 1)[0].strip()
        chunk_size = int(size_token, 16)
        if chunk_size == 0:
            # Drain optional trailers until blank line.
            while True:
                trailer = await asyncio.wait_for(reader.readline(), timeout=timeout)
                if not trailer or trailer in (b"\r\n", b"\n"):
                    break
            break
        if len(chunks) + chunk_size > _MAX_HTTP_BODY_BYTES:
            raise ValueError("HTTP chunked body exceeds limit")
        chunk_data = await asyncio.wait_for(reader.readexactly(chunk_size), timeout=timeout)
        chunks.extend(chunk_data)
        await asyncio.wait_for(reader.readexactly(2), timeout=timeout)
    return bytes(chunks)


async def _read_http_body(
    reader: asyncio.StreamReader,
    headers: Sequence[tuple[str, str]],
    *,
    is_response: bool = False,
    status_code: int = 200,
    request_method: str = "GET",
    timeout: float = 15.0,
) -> bytes:
    if is_response and (
        request_method.upper() == "HEAD"
        or 100 <= status_code < 200
        or status_code in (204, 304)
    ):
        return b""
    transfer_encoding = ""
    content_length: int | None = None
    for k, v in headers:
        lk = k.lower()
        if lk == "transfer-encoding":
            transfer_encoding = v.lower()
        elif lk == "content-length":
            try:
                content_length = max(0, int(v.strip()))
            except ValueError:
                content_length = 0
    if "chunked" in transfer_encoding:
        return await _read_chunked_body(reader, timeout=timeout)
    if content_length is not None:
        if content_length > _MAX_HTTP_BODY_BYTES:
            raise ValueError("HTTP body exceeds limit")
        if content_length == 0:
            return b""
        return await asyncio.wait_for(reader.readexactly(content_length), timeout=timeout)
    if is_response:
        buf = bytearray()
        while len(buf) < _MAX_HTTP_BODY_BYTES:
            part = await asyncio.wait_for(reader.read(16384), timeout=timeout)
            if not part:
                break
            buf.extend(part)
        return bytes(buf)
    return b""


async def _read_http_response(
    reader: asyncio.StreamReader,
    *,
    request_method: str = "GET",
    timeout: float = 15.0,
) -> tuple[int, str, list[tuple[str, str]], bytes]:
    for _ in range(8):
        raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=timeout)
        lines = raw_head.decode("latin-1", errors="replace").split("\r\n")
        if not lines or not lines[0]:
            raise ValueError("Empty upstream HTTP response")
        parts = lines[0].split(" ", 2)
        status_code = int(parts[1]) if len(parts) >= 2 else 502
        reason_phrase = parts[2] if len(parts) >= 3 else "OK"
        headers: list[tuple[str, str]] = []
        for line in lines[1:]:
            if not line or ":" not in line:
                continue
            name, value = line.split(":", 1)
            headers.append((name.strip(), value.strip()))
        # RFC 9110: skip interim 1xx informational responses (e.g. 100 Continue,
        # 103 Early Hints) except 101 Switching Protocols until final status.
        if 100 <= status_code < 200 and status_code != 101:
            continue
        body = await _read_http_body(
            reader,
            headers,
            is_response=True,
            status_code=status_code,
            request_method=request_method,
            timeout=timeout,
        )
        return status_code, reason_phrase, headers, body
    raise ValueError("Too many interim 1xx HTTP responses from upstream")


class CredentialMaskingHttpProxy:
    """Lightweight loopback HTTP/HTTPS MITM proxy enforcing CredentialBroker & SSRF/allowlist rules."""

    def __init__(
        self,
        broker: CredentialBroker,
        *,
        host: str = "127.0.0.1",
        port: int = 0,
        transport: httpx.AsyncBaseTransport | None = None,
        allowed_hosts: Sequence[str] | None = None,
        open_non_credential_hosts: bool = False,
        enable_https_mitm: bool = True,
        upstream_ssl_context: ssl.SSLContext | None = None,
    ) -> None:
        self._broker = broker
        self._host = host
        self._requested_port = port
        self._transport = transport
        self._allowed_hosts: tuple[str, ...] = (
            tuple(_normalize_host(h) for h in allowed_hosts if _normalize_host(h))
            if allowed_hosts is not None
            else broker.all_allowed_hosts
        )
        self._open_non_credential_hosts = bool(open_non_credential_hosts)
        self._enable_https_mitm = bool(enable_https_mitm)
        self._upstream_ssl_context = upstream_ssl_context
        self._default_upstream_ssl_context: ssl.SSLContext | None = None
        self._mitm_ca: _EphemeralProxyCA | None = None
        self._server: asyncio.AbstractServer | None = None
        self._audit: list[dict[str, Any]] = []
        self._bound_port: int = 0

    @property
    def broker(self) -> CredentialBroker:
        return self._broker

    @property
    def ca_cert_path(self) -> str:
        return self._mitm_ca.ca_bundle_path if self._mitm_ca is not None else ""

    @property
    def ca_startup_env_values(self) -> dict[str, str]:
        return self._mitm_ca.startup_env_values if self._mitm_ca is not None else {}

    @property
    def url(self) -> str:
        if not self._bound_port:
            return ""
        return f"http://{self._host}:{self._bound_port}"

    @property
    def audit_log(self) -> list[dict[str, Any]]:
        return list(self._audit)

    async def _destination_allowed_async(self, host: str, port: int) -> tuple[bool, str, str | None]:
        norm_host = _normalize_host(host)
        if not norm_host or _is_forbidden_hostname(norm_host):
            return False, "forbidden_private_or_ip_host", None
        if not self._open_non_credential_hosts and not host_matches_allowlist(norm_host, self._allowed_hosts):
            return False, "host_not_allowlisted", None
        if self._transport is not None:
            return True, "", None
        pinned_ip, dns_err = await _resolve_and_validate_pinned_ip(norm_host, port)
        if pinned_ip is None:
            return False, dns_err or "dns_resolution_failed", None
        return True, "", pinned_ip

    def _destination_allowed(self, host: str, port: int) -> tuple[bool, str]:
        norm_host = _normalize_host(host)
        if not norm_host or _is_forbidden_hostname(norm_host):
            return False, "forbidden_private_or_ip_host"
        if not self._open_non_credential_hosts and not host_matches_allowlist(norm_host, self._allowed_hosts):
            return False, "host_not_allowlisted"
        if self._transport is None and _dns_resolves_to_forbidden_ip(norm_host, port):
            return False, "dns_resolved_private_ip"
        return True, ""

    async def _write_error(self, writer: asyncio.StreamWriter, status: str, message: bytes) -> None:
        writer.write(
            (
                f"HTTP/1.1 {status}\r\n"
                f"Content-Length: {len(message)}\r\n"
                "Connection: close\r\n\r\n"
            ).encode("latin-1")
            + message
        )
        await writer.drain()

    def _scrub_response_body(self, resp_headers: Sequence[tuple[str, str]], resp_body: bytes) -> bytes:
        content_type = ""
        content_encoding = ""
        for k, v in resp_headers:
            lk = k.lower()
            if lk == "content-type":
                content_type = v.lower()
            elif lk == "content-encoding":
                content_encoding = v.lower()
        if content_encoding and content_encoding not in {"identity"}:
            return resp_body
        if (
            not content_type
            or "text" in content_type
            or "json" in content_type
            or "xml" in content_type
            or "javascript" in content_type
        ):
            scrubbed = self._broker.scrub_text(resp_body.decode("utf-8", errors="replace"))
            return scrubbed.encode("utf-8")
        return resp_body

    async def _forward_request(
        self,
        *,
        method: str,
        target_url: str,
        request_target: str,
        norm_host: str,
        port: int,
        use_tls: bool,
        pinned_ip: str | None,
        headers: Mapping[str, str],
        body: bytes,
    ) -> tuple[int, str, list[tuple[str, str]], bytes]:
        if self._transport is not None:
            async with httpx.AsyncClient(
                follow_redirects=False,
                trust_env=False,
                transport=self._transport,
                timeout=15.0,
            ) as client:
                resp = await client.request(
                    method,
                    target_url,
                    headers=dict(headers),
                    content=body,
                )
            resp_headers = list(resp.headers.multi_items())
            return resp.status_code, resp.reason_phrase or "OK", resp_headers, resp.content

        if not pinned_ip:
            raise OSError("Missing validated pinned IP for upstream connection")

        if use_tls:
            upstream_ssl = self._upstream_ssl_context
            if upstream_ssl is None:
                if self._default_upstream_ssl_context is None:
                    self._default_upstream_ssl_context = _build_upstream_tls_ssl_context(
                        managed_ca_pem=(
                            self._mitm_ca._ca_pem if self._mitm_ca is not None else b""
                        ),
                    )
                upstream_ssl = self._default_upstream_ssl_context
        else:
            upstream_ssl = None
        upstream_reader, upstream_writer = await asyncio.wait_for(
            asyncio.open_connection(
                host=pinned_ip,
                port=port,
                ssl=upstream_ssl,
                server_hostname=norm_host if use_tls else None,
            ),
            timeout=10.0,
        )
        try:
            default_port = 443 if use_tls else 80
            host_header = norm_host if port == default_port else f"{norm_host}:{port}"
            req_lines = [
                f"{method} {request_target} HTTP/1.1\r\n",
                f"Host: {host_header}\r\n",
                "Connection: close\r\n",
            ]
            for k, v in headers.items():
                lk = k.lower()
                if lk in _HOP_BY_HOP_HEADERS or lk in {"host", "content-length", "expect"}:
                    continue
                req_lines.append(f"{k}: {v}\r\n")
            if body or method in {"POST", "PUT", "PATCH"}:
                req_lines.append(f"Content-Length: {len(body)}\r\n")
            upstream_writer.write("".join(req_lines).encode("latin-1") + b"\r\n" + body)
            await upstream_writer.drain()
            return await _read_http_response(upstream_reader, request_method=method, timeout=15.0)
        finally:
            upstream_writer.close()
            try:
                await upstream_writer.wait_closed()
            except Exception:
                pass

    async def _write_http_response(
        self,
        writer: asyncio.StreamWriter,
        status_code: int,
        reason_phrase: str,
        resp_headers: Sequence[tuple[str, str]],
        resp_body: bytes,
    ) -> None:
        scrubbed_body = self._scrub_response_body(resp_headers, resp_body)
        status_line = f"HTTP/1.1 {status_code} {reason_phrase or 'OK'}\r\n"
        out_lines: list[str] = []
        for k, v in resp_headers:
            lk = k.lower()
            if lk in _HOP_BY_HOP_HEADERS or lk == "content-length":
                continue
            out_lines.append(f"{k}: {v}\r\n")
        out_lines.append(f"Content-Length: {len(scrubbed_body)}\r\n")
        out_lines.append("Connection: close\r\n")
        writer.write((status_line + "".join(out_lines) + "\r\n").encode("latin-1") + scrubbed_body)
        await writer.drain()

    async def _handle_connect_mitm(
        self,
        *,
        norm_host: str,
        port: int,
        pinned_ip: str | None,
        client_reader: asyncio.StreamReader,
        client_writer: asyncio.StreamWriter,
    ) -> None:
        assert self._mitm_ca is not None
        self._audit.append(
            {
                "action": "connect_mitm_allowed",
                "host": norm_host,
                "port": port,
            }
        )
        client_writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        await client_writer.drain()

        server_ssl = self._mitm_ca.ssl_context_for_host(norm_host)
        await asyncio.wait_for(client_writer.start_tls(server_ssl), timeout=10.0)

        try:
            raw_head = await asyncio.wait_for(client_reader.readuntil(b"\r\n\r\n"), timeout=15.0)
        except Exception:
            return
        lines = raw_head.decode("latin-1", errors="replace").split("\r\n")
        if not lines or not lines[0]:
            return
        parts = lines[0].split(" ", 2)
        if len(parts) < 2:
            return
        method, raw_path = parts[0].upper(), parts[1]
        if raw_path.startswith("http://") or raw_path.startswith("https://"):
            parsed_path = urlsplit(raw_path)
            request_target = parsed_path.path or "/"
            if parsed_path.query:
                request_target = f"{request_target}?{parsed_path.query}"
        else:
            request_target = raw_path if raw_path.startswith("/") else f"/{raw_path}"

        raw_header_pairs: list[tuple[str, str]] = []
        req_headers: dict[str, str] = {}
        expects_continue = False
        for line in lines[1:]:
            if not line or ":" not in line:
                continue
            name, value = line.split(":", 1)
            k = name.strip()
            v = value.strip()
            raw_header_pairs.append((k, v))
            lk = k.lower()
            if lk == "expect" and "100-continue" in v.lower():
                expects_continue = True
                continue
            if lk in {"host", "proxy-connection", "connection"}:
                continue
            req_headers[k] = v

        if expects_continue:
            client_writer.write(b"HTTP/1.1 100 Continue\r\n\r\n")
            await client_writer.drain()
        body = await _read_http_body(client_reader, raw_header_pairs, is_response=False, timeout=15.0)
        authority = norm_host if port == 443 else f"{norm_host}:{port}"
        target_url = f"https://{authority}{request_target}"
        injected_headers, events = self._broker.inject_outbound_headers(target_url, req_headers)
        self._audit.extend(events)

        try:
            status_code, reason_phrase, resp_headers, resp_body = await self._forward_request(
                method=method,
                target_url=target_url,
                request_target=request_target,
                norm_host=norm_host,
                port=port,
                use_tls=True,
                pinned_ip=pinned_ip,
                headers=injected_headers,
                body=body,
            )
            await self._write_http_response(
                client_writer, status_code, reason_phrase, resp_headers, resp_body
            )
        except Exception as exc:
            err_msg = self._broker.scrub_text(str(exc)).encode("utf-8")
            await self._write_error(client_writer, "502 Bad Gateway", err_msg)

    async def _handle_connect(
        self,
        target: str,
        client_reader: asyncio.StreamReader,
        client_writer: asyncio.StreamWriter,
    ) -> None:
        host_part = target.strip()
        port = 443
        if host_part.startswith("["):
            end_bracket = host_part.find("]")
            if end_bracket == -1:
                await self._write_error(client_writer, "400 Bad Request", b"Malformed CONNECT authority")
                return
            host = host_part[1:end_bracket]
            rest = host_part[end_bracket + 1 :]
            if rest.startswith(":"):
                try:
                    port = int(rest[1:])
                except ValueError:
                    await self._write_error(client_writer, "400 Bad Request", b"Invalid CONNECT port")
                    return
        elif ":" in host_part:
            host, raw_port = host_part.rsplit(":", 1)
            try:
                port = int(raw_port)
            except ValueError:
                await self._write_error(client_writer, "400 Bad Request", b"Invalid CONNECT port")
                return
        else:
            host = host_part

        norm_host = _normalize_host(host)
        if port not in _ALLOWED_CONNECT_PORTS:
            self._audit.append(
                {
                    "action": "blocked_connect",
                    "host": norm_host,
                    "port": port,
                    "reason": "disallowed_port",
                }
            )
            await self._write_error(client_writer, "403 Forbidden", b"CONNECT port is not permitted.")
            return

        allowed, reason, pinned_ip = await self._destination_allowed_async(norm_host, port)
        if not allowed:
            self._audit.append(
                {
                    "action": "blocked_connect",
                    "host": norm_host,
                    "port": port,
                    "reason": reason,
                }
            )
            await self._write_error(client_writer, "403 Forbidden", f"CONNECT destination blocked: {reason}".encode("utf-8"))
            return

        if (
            self._enable_https_mitm
            and self._mitm_ca is not None
            and self._broker.has_rules_for_host(norm_host)
        ):
            await self._handle_connect_mitm(
                norm_host=norm_host,
                port=port,
                pinned_ip=pinned_ip,
                client_reader=client_reader,
                client_writer=client_writer,
            )
            return

        connect_target = pinned_ip or norm_host
        try:
            upstream_reader, upstream_writer = await asyncio.wait_for(
                asyncio.open_connection(connect_target, port),
                timeout=10.0,
            )
        except Exception as exc:
            err_msg = self._broker.scrub_text(str(exc)).encode("utf-8")
            await self._write_error(client_writer, "502 Bad Gateway", err_msg)
            return

        self._audit.append(
            {
                "action": "connect_tunnel_allowed",
                "host": norm_host,
                "port": port,
            }
        )
        client_writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        await client_writer.drain()

        async def _pipe(src: asyncio.StreamReader, dst: asyncio.StreamWriter) -> None:
            try:
                while True:
                    chunk = await src.read(16384)
                    if not chunk:
                        break
                    dst.write(chunk)
                    await dst.drain()
            except Exception:
                pass
            finally:
                try:
                    if dst.can_write_eof():
                        dst.write_eof()
                except Exception:
                    pass

        try:
            await asyncio.gather(
                _pipe(client_reader, upstream_writer),
                _pipe(upstream_reader, client_writer),
                return_exceptions=True,
            )
        finally:
            upstream_writer.close()
            try:
                await upstream_writer.wait_closed()
            except Exception:
                pass

    async def start(self) -> str:
        if self._server is not None:
            return self.url
        if self._enable_https_mitm and self._mitm_ca is None and self._broker.all_allowed_hosts:
            self._mitm_ca = _EphemeralProxyCA()
        try:
            if self._upstream_ssl_context is None and self._default_upstream_ssl_context is None:
                self._default_upstream_ssl_context = _build_upstream_tls_ssl_context(
                    managed_ca_pem=self._mitm_ca._ca_pem if self._mitm_ca is not None else b"",
                )
            self._server = await asyncio.start_server(
                self._handle_client, self._host, self._requested_port
            )
            sockets = self._server.sockets or []
            if sockets:
                self._bound_port = int(sockets[0].getsockname()[1])
        except BaseException:
            server = self._server
            self._server = None
            self._bound_port = 0
            self._default_upstream_ssl_context = None
            ca = self._mitm_ca
            self._mitm_ca = None
            if ca is not None:
                ca.close()
            if server is not None:
                server.close()
            raise
        return self.url

    async def aclose(self) -> None:
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()
            self._server = None
        self._bound_port = 0
        self._default_upstream_ssl_context = None
        if self._mitm_ca is not None:
            self._mitm_ca.close()
            self._mitm_ca = None

    async def _handle_client(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        try:
            raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
        except Exception:
            writer.close()
            return

        head_text = raw_head.decode("latin-1", errors="replace")
        lines = head_text.split("\r\n")
        if not lines or not lines[0]:
            writer.close()
            return
        parts = lines[0].split(" ", 2)
        if len(parts) < 2:
            writer.close()
            return
        method, target = parts[0].upper(), parts[1]
        if method == "CONNECT":
            try:
                await self._handle_connect(target, reader, writer)
            finally:
                writer.close()
                try:
                    await writer.wait_closed()
                except Exception:
                    pass
            return
        if target.startswith("/http://") or target.startswith("/https://"):
            target = target[1:]

        parsed_target = urlsplit(target)
        target_scheme = parsed_target.scheme.lower()
        target_host = _normalize_host(parsed_target.hostname or "")
        try:
            target_port = parsed_target.port or (443 if target_scheme == "https" else 80)
        except ValueError:
            target_port = -1

        if target_scheme not in {"http", "https"} or target_port <= 0:
            self._audit.append(
                {
                    "action": "blocked_proxy_destination",
                    "host": target_host,
                    "reason": "invalid_target_url",
                }
            )
            await self._write_error(writer, "403 Forbidden", b"Unsupported proxy target URL.")
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
            return

        allowed, reason, pinned_ip = await self._destination_allowed_async(target_host, target_port)
        if not allowed:
            self._audit.append(
                {
                    "action": "blocked_proxy_destination",
                    "host": target_host,
                    "port": target_port,
                    "reason": reason,
                }
            )
            await self._write_error(writer, "403 Forbidden", f"Proxy destination blocked: {reason}".encode("utf-8"))
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
            return

        raw_header_pairs: list[tuple[str, str]] = []
        req_headers: dict[str, str] = {}
        expects_continue = False
        for line in lines[1:]:
            if not line or ":" not in line:
                continue
            name, value = line.split(":", 1)
            k = name.strip()
            v = value.strip()
            raw_header_pairs.append((k, v))
            lk = k.lower()
            if lk == "expect" and "100-continue" in v.lower():
                expects_continue = True
                continue
            if lk in {"host", "proxy-connection", "connection"}:
                continue
            req_headers[k] = v

        if expects_continue:
            writer.write(b"HTTP/1.1 100 Continue\r\n\r\n")
            await writer.drain()
        body = await _read_http_body(reader, raw_header_pairs, is_response=False, timeout=10.0)

        injected_headers, events = self._broker.inject_outbound_headers(target, req_headers)
        self._audit.extend(events)

        request_target = parsed_target.path or "/"
        if parsed_target.query:
            request_target = f"{request_target}?{parsed_target.query}"

        try:
            status_code, reason_phrase, resp_headers, resp_body = await self._forward_request(
                method=method,
                target_url=target,
                request_target=request_target,
                norm_host=target_host,
                port=target_port,
                use_tls=(target_scheme == "https"),
                pinned_ip=pinned_ip,
                headers=injected_headers,
                body=body,
            )
            await self._write_http_response(
                writer, status_code, reason_phrase, resp_headers, resp_body
            )
        except Exception as exc:
            err_msg = self._broker.scrub_text(str(exc)).encode("utf-8")
            await self._write_error(writer, "502 Bad Gateway", err_msg)
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass


def _extract_policy_allowed_hosts(config: Any) -> tuple[str, ...]:
    """Read allowed hosts from real `ApplicationNetworkPolicy` / `DestinationPolicy` or config fallback.

    Applies `None < Allow < Deny` precedence (`codex-rs/network-proxy/src/config.rs:25-33`)
    so hosts present in `denied_hosts`/`denied_domains`/`domains[h]="deny"` are excluded.
    """
    net_policy = getattr(config, "application_network_policy", None)
    hosts: list[str] = []
    denied_hosts: list[str] = []
    if net_policy is not None:
        controller = getattr(net_policy, "controller", None)
        dest_policy = getattr(controller, "destination_policy", None) if controller is not None else None
        if dest_policy is not None and getattr(dest_policy, "allowed_hosts", None):
            hosts.extend(str(h) for h in dest_policy.allowed_hosts if h)
        elif getattr(net_policy, "allowed_hosts", None):
            hosts.extend(str(h) for h in net_policy.allowed_hosts if h)
        elif getattr(net_policy, "allowed_domains", None):
            hosts.extend(str(h) for h in net_policy.allowed_domains if h)
        if dest_policy is not None and getattr(dest_policy, "denied_hosts", None):
            denied_hosts.extend(str(h) for h in dest_policy.denied_hosts if h)
        if getattr(net_policy, "denied_hosts", None):
            denied_hosts.extend(str(h) for h in net_policy.denied_hosts if h)
        if getattr(net_policy, "denied_domains", None):
            denied_hosts.extend(str(h) for h in net_policy.denied_domains if h)

    stack = getattr(config, "config_layer_stack", None)
    requirements = getattr(stack, "requirements", None) if stack is not None else None
    if requirements is not None:
        dest_policy = getattr(requirements, "application_network_policy", None)
        if not hosts and dest_policy is not None and getattr(dest_policy, "allowed_hosts", None):
            hosts.extend(str(h) for h in dest_policy.allowed_hosts if h)
        if dest_policy is not None and getattr(dest_policy, "denied_hosts", None):
            denied_hosts.extend(str(h) for h in dest_policy.denied_hosts if h)
        net_constraints = getattr(requirements, "network_constraints", None)
        if isinstance(net_constraints, Mapping):
            if not hosts:
                raw_allowed = net_constraints.get("allowed_domains")
                if isinstance(raw_allowed, Sequence) and not isinstance(raw_allowed, (str, bytes)):
                    hosts.extend(str(h) for h in raw_allowed if h)
                domains_map = net_constraints.get("domains")
                if isinstance(domains_map, Mapping):
                    hosts.extend(str(k) for k, v in domains_map.items() if str(v).lower() == "allow")
            raw_denied = net_constraints.get("denied_domains")
            if isinstance(raw_denied, Sequence) and not isinstance(raw_denied, (str, bytes)):
                denied_hosts.extend(str(h) for h in raw_denied if h)
            domains_map = net_constraints.get("domains")
            if isinstance(domains_map, Mapping):
                denied_hosts.extend(str(k) for k, v in domains_map.items() if str(v).lower() == "deny")

    denied_norm = {_normalize_host(h) for h in denied_hosts if _normalize_host(h)}
    return tuple(
        dict.fromkeys(
            norm
            for h in hosts
            if (norm := _normalize_host(h)) and norm not in denied_norm
        )
    )


_CREDENTIAL_PLACEHOLDER_PREFIX = "minicode_cred_"
# Aligned with codex-rs/network-proxy/src/proxy.rs:609-728.
_DEFAULT_NO_PROXY_ENTRIES: tuple[str, ...] = (
    "localhost",
    "127.0.0.1",
    "::1",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
)
_HTTP_PROXY_ENV_KEYS: tuple[str, ...] = (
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
)
_WEBSOCKET_PROXY_ENV_KEYS: tuple[str, ...] = (
    "WS_PROXY",
    "WSS_PROXY",
    "ws_proxy",
    "wss_proxy",
)
_ALL_PROXY_ENV_KEYS: tuple[str, ...] = ("ALL_PROXY", "all_proxy")
_FTP_PROXY_ENV_KEYS: tuple[str, ...] = ("FTP_PROXY", "ftp_proxy")
# Aligned with codex-rs/network-proxy/src/certs.rs:274-286.
_CUSTOM_CA_ENV_KEYS: tuple[str, ...] = (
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
)
_NO_PROXY_ENV_KEYS: tuple[str, ...] = (
    "NO_PROXY",
    "no_proxy",
    "NPM_CONFIG_NOPROXY",
    "npm_config_noproxy",
    "YARN_NO_PROXY",
    "BUNDLE_NO_PROXY",
)
# Aligned with codex-rs/network-proxy/src/{proxy.rs:627-680,attribution.rs:14,credential_broker.rs:43-44,aws_sigv4.rs:236}.
PROXY_ACTIVE_ENV_KEY = "CODEX_NETWORK_PROXY_ACTIVE"
CREDENTIAL_BROKER_ACTIVE_ENV_KEY = "CODEX_NETWORK_PROXY_CREDENTIAL_BROKER_ACTIVE"
BROKERED_CREDENTIALS_ENV_KEY = "CODEX_NETWORK_PROXY_BROKERED_CREDENTIALS"
ALLOW_LOCAL_BINDING_ENV_KEY = "CODEX_NETWORK_ALLOW_LOCAL_BINDING"
WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY = "CODEX_WINDOWS_SANDBOX_PROXY_PORTS"
PROXY_ATTRIBUTION_TOKEN_ENV_KEY = "CODEX_NETWORK_PROXY_ATTRIBUTION"
ELECTRON_GET_USE_PROXY_ENV_KEY = "ELECTRON_GET_USE_PROXY"
NODE_USE_ENV_PROXY_ENV_KEY = "NODE_USE_ENV_PROXY"
AWS_CA_BUNDLE_ENV_KEY = "AWS_CA_BUNDLE"
PROXY_ENV_KEYS: tuple[str, ...] = (
    PROXY_ACTIVE_ENV_KEY,
    CREDENTIAL_BROKER_ACTIVE_ENV_KEY,
    BROKERED_CREDENTIALS_ENV_KEY,
    ALLOW_LOCAL_BINDING_ENV_KEY,
    *((WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY,) if sys.platform == "win32" else ()),
    PROXY_ATTRIBUTION_TOKEN_ENV_KEY,
    ELECTRON_GET_USE_PROXY_ENV_KEY,
    NODE_USE_ENV_PROXY_ENV_KEY,
    *_HTTP_PROXY_ENV_KEYS,
    *_WEBSOCKET_PROXY_ENV_KEYS,
    *_NO_PROXY_ENV_KEYS,
    *_ALL_PROXY_ENV_KEYS,
    *_FTP_PROXY_ENV_KEYS,
)
# Public aliases so downstream callers (doctor_service, official_agents_service)
# reuse the single source of truth from codex-rs/network-proxy/src/{proxy.rs,certs.rs}.
HTTP_PROXY_ENV_KEYS: tuple[str, ...] = _HTTP_PROXY_ENV_KEYS
WEBSOCKET_PROXY_ENV_KEYS: tuple[str, ...] = _WEBSOCKET_PROXY_ENV_KEYS
ALL_PROXY_ENV_KEYS: tuple[str, ...] = _ALL_PROXY_ENV_KEYS
FTP_PROXY_ENV_KEYS: tuple[str, ...] = _FTP_PROXY_ENV_KEYS
NO_PROXY_ENV_KEYS: tuple[str, ...] = _NO_PROXY_ENV_KEYS
CUSTOM_CA_ENV_KEYS: tuple[str, ...] = _CUSTOM_CA_ENV_KEYS
PROXY_URL_ENV_KEYS: tuple[str, ...] = (
    *_HTTP_PROXY_ENV_KEYS,
    *_WEBSOCKET_PROXY_ENV_KEYS,
    *_ALL_PROXY_ENV_KEYS,
    *_FTP_PROXY_ENV_KEYS,
)
MANAGED_PROXY_CONTROL_ENV_KEYS: tuple[str, ...] = (
    PROXY_ACTIVE_ENV_KEY,
    CREDENTIAL_BROKER_ACTIVE_ENV_KEY,
    BROKERED_CREDENTIALS_ENV_KEY,
    ALLOW_LOCAL_BINDING_ENV_KEY,
    *((WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY,) if sys.platform == "win32" else ()),
    PROXY_ATTRIBUTION_TOKEN_ENV_KEY,
    ELECTRON_GET_USE_PROXY_ENV_KEY,
    NODE_USE_ENV_PROXY_ENV_KEY,
)
_PROXY_ENV_KEY_SET: frozenset[str] = frozenset(PROXY_ENV_KEYS)


def _env_key_matches(candidate: str, expected: str) -> bool:
    """Match `codex-rs/network-proxy/src/credential_broker.rs:243-249`."""
    if sys.platform == "win32":
        return candidate.lower() == expected.lower()
    return candidate == expected


def _env_entry(env: Mapping[str, str], key: str) -> tuple[str, str] | None:
    """Match `codex-rs/network-proxy/src/credential_broker.rs:251-255`."""
    for candidate, value in env.items():
        if _env_key_matches(candidate, key):
            return candidate, value
    return None


def _env_value(env: Mapping[str, str], key: str) -> str | None:
    """Match `codex-rs/network-proxy/src/credential_broker.rs:257-259`."""
    entry = _env_entry(env, key)
    return entry[1] if entry is not None else None


def marked_credential_dummy_env_keys(env: Mapping[str, str]) -> list[str]:
    """Return env keys whose current values still match brokered dummy markers.

    Aligned with `codex-rs/network-proxy/src/credential_broker/environment.rs:275-284`.
    Treats `BROKERED_CREDENTIALS_ENV_KEY` as untrusted JSON `Vec<(String, String)>`:
    malformed payloads and keys whose values were changed are ignored.
    """
    raw_marker = _env_value(env, BROKERED_CREDENTIALS_ENV_KEY)
    if not raw_marker:
        return []
    try:
        parsed = json.loads(raw_marker)
    except (TypeError, ValueError):
        return []
    if not isinstance(parsed, list):
        return []
    pairs: list[tuple[str, str]] = []
    for item in parsed:
        if (
            not isinstance(item, list)
            or len(item) != 2
            or not isinstance(item[0], str)
            or not isinstance(item[1], str)
        ):
            # Match serde_json::from_str::<Vec<(String, String)>> failing on any bad element.
            return []
        pairs.append((item[0], item[1]))
    matched: list[str] = []
    for key, dummy_value in pairs:
        entry = _env_entry(env, key)
        if entry is not None and entry[1] == dummy_value:
            matched.append(entry[0])
    return matched


def is_managed_proxy_env_var(key: str, value: str) -> bool:
    """Return whether `(key, value)` is managed by the network proxy.

    Aligned with `codex-rs/network-proxy/src/proxy.rs:682-697`
    (checking `AWS_CA_BUNDLE` + `CUSTOM_CA_ENV_KEYS` via
    `certs.rs:605-611` `is_managed_mitm_ca_trust_bundle_path`).
    """
    if key in _PROXY_ENV_KEY_SET:
        return True
    if key == AWS_CA_BUNDLE_ENV_KEY or key in _CUSTOM_CA_ENV_KEYS:
        return is_managed_mitm_ca_trust_bundle_path(value)
    if sys.platform == "darwin":
        return key == GIT_SSH_COMMAND_ENV_KEY and value.startswith(
            CODEX_PROXY_GIT_SSH_COMMAND_MARKER
        )
    return False


def strip_managed_proxy_env(env: dict[str, str]) -> None:
    """Remove managed proxy vars and unchanged brokered dummy vars in place.

    Aligned with `codex-rs/network-proxy/src/proxy.rs:699-705`.
    """
    brokered_dummy_keys = set(marked_credential_dummy_env_keys(env))
    for key in list(env):
        if key in brokered_dummy_keys or is_managed_proxy_env_var(key, env[key]):
            del env[key]


def _validate_proxy_endpoint(url: str, *, allowed_schemes: frozenset[str], label: str) -> str:
    trimmed = str(url or "").strip()
    parsed = urlsplit(trimmed)
    scheme = parsed.scheme.lower()
    if scheme not in allowed_schemes or not parsed.hostname:
        raise ValueError(f"Invalid {label} endpoint URL: {url!r}")
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError(f"Invalid {label} endpoint port: {url!r}") from exc
    if port is not None and not (1 <= port <= 65535):
        raise ValueError(f"Invalid {label} endpoint port: {url!r}")
    return trimmed


# Aligned with codex-rs/network-proxy/src/proxy.rs:729-769,846-860.
GIT_SSH_COMMAND_ENV_KEY = "GIT_SSH_COMMAND"
CODEX_PROXY_GIT_SSH_COMMAND_MARKER = "CODEX_PROXY_GIT_SSH_COMMAND=1 "
_CODEX_PROXY_GIT_SSH_COMMAND_PREFIX = (
    "CODEX_PROXY_GIT_SSH_COMMAND=1 ssh -o ProxyCommand='nc -X 5 -x "
)
_CODEX_PROXY_GIT_SSH_COMMAND_SUFFIX = " %h %p'"


def _is_codex_proxy_git_ssh_command(command: str) -> bool:
    return command.startswith(_CODEX_PROXY_GIT_SSH_COMMAND_PREFIX) and command.endswith(
        _CODEX_PROXY_GIT_SSH_COMMAND_SUFFIX
    )


def _format_socks_addr_for_nc(socks_url: str) -> str | None:
    """Return `host:port` (or `[ipv6]:port`) for SOCKS5 URLs, rejecting unsafe chars."""
    parsed = urlsplit(socks_url)
    if parsed.scheme.lower() not in {"socks5", "socks5h"}:
        return None
    raw_host = parsed.hostname or ""
    port = parsed.port if parsed.port is not None else 1080
    try:
        ip_obj = ipaddress.ip_address(raw_host)
    except ValueError:
        if not raw_host or not re.fullmatch(r"[A-Za-z0-9.-]+", raw_host):
            raise ValueError(f"Invalid SOCKS proxy endpoint hostname: {socks_url!r}")
        return f"{raw_host}:{port}"
    if isinstance(ip_obj, ipaddress.IPv6Address):
        return f"[{ip_obj}]:{port}"
    return f"{ip_obj}:{port}"


def _codex_proxy_git_ssh_command(socks_addr: str) -> str:
    return f"{_CODEX_PROXY_GIT_SSH_COMMAND_PREFIX}{socks_addr}{_CODEX_PROXY_GIT_SSH_COMMAND_SUFFIX}"


def _merge_no_proxy(existing: str) -> str:
    entries: list[str] = []
    seen: set[str] = set()
    for raw in (*str(existing or "").split(","), *_DEFAULT_NO_PROXY_ENTRIES):
        item = raw.strip()
        if not item:
            continue
        key = item.lower()
        if key not in seen:
            seen.add(key)
            entries.append(item)
    return ",".join(entries)


def build_rules_from_config(
    config: Any,
    env: Mapping[str, str],
    *,
    inherit_os_env: bool = True,
) -> list[CredentialRule]:
    """Derive per-credential host-scoped masking rules from configured allowlists and process env."""
    if not getattr(config, "enable_network_credential_masking", False):
        return []
    policy_allowed_hosts = _extract_policy_allowed_hosts(config)
    effective_env: dict[str, str] = (
        {
            k: v
            for k, v in os.environ.items()
            if not str(v).startswith(_CREDENTIAL_PLACEHOLDER_PREFIX)
        }
        if inherit_os_env
        else {}
    )
    for k, v in env.items():
        if v is None:
            continue
        val_str = str(v)
        # Idempotency guard: never let an already-masked dummy placeholder from
        # a reused SandboxPolicy snapshot overwrite the real secret in os.environ
        # or register a dummy-to-dummy rule.
        if val_str.startswith(_CREDENTIAL_PLACEHOLDER_PREFIX):
            continue
        effective_env[str(k)] = val_str

    rules: list[CredentialRule] = []
    seen_vars: set[str] = set()

    # Optional explicit per-credential bindings on config (intersected with policy allowlist).
    explicit_rules = getattr(config, "network_credential_rules", None)
    if isinstance(explicit_rules, Mapping):
        for var_name, raw_hosts in explicit_rules.items():
            clean_var = str(var_name or "").strip()
            secret_value = str(effective_env.get(clean_var) or "")
            if not clean_var or not secret_value:
                continue
            host_list = (
                [raw_hosts]
                if isinstance(raw_hosts, str)
                else [str(item) for item in raw_hosts]
                if isinstance(raw_hosts, Sequence)
                else []
            )
            scoped_hosts = _intersect_allowed_hosts(host_list, policy_allowed_hosts)
            if scoped_hosts:
                rules.append(
                    CredentialRule(
                        env_var=clean_var,
                        secret_value=secret_value,
                        allowed_hosts=scoped_hosts,
                    )
                )
                seen_vars.add(clean_var)

    # Built-in provider credentials: strictly bound to their own canonical provider host(s)
    # intersected with the active policy allowlist (never cross-bound to unrelated domains).
    for var_name, canonical_hosts in _BUILTIN_CREDENTIAL_HOSTS.items():
        if var_name in seen_vars:
            continue
        secret_value = str(effective_env.get(var_name) or "")
        if not secret_value:
            continue
        scoped_hosts = _intersect_allowed_hosts(canonical_hosts, policy_allowed_hosts)
        if scoped_hosts:
            rules.append(
                CredentialRule(
                    env_var=var_name,
                    secret_value=secret_value,
                    allowed_hosts=scoped_hosts,
                )
            )
    return rules


class _CredentialProxyRuntime:
    """Dedicated background event loop hosting loopback CredentialMaskingHttpProxy instances."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._proxies: dict[tuple[Any, ...], CredentialMaskingHttpProxy] = {}

    def _ensure_loop_locked(self) -> asyncio.AbstractEventLoop:
        if self._loop is not None and not self._loop.is_closed():
            return self._loop
        loop = asyncio.new_event_loop()
        ready = threading.Event()

        def _runner() -> None:
            asyncio.set_event_loop(loop)
            ready.set()
            loop.run_forever()

        thread = threading.Thread(target=_runner, name="minicode-credential-proxy", daemon=True)
        thread.start()
        ready.wait(timeout=2.0)
        self._loop = loop
        self._thread = thread
        return loop

    def ensure_proxy_session_with_ca_env(
        self,
        broker: CredentialBroker,
        *,
        policy_allowed_hosts: Sequence[str] | None = None,
    ) -> tuple[str, CredentialBroker, str, dict[str, str]]:
        sig = broker.signature
        if not sig:
            return "", broker, "", {}
        norm_policy = tuple(
            dict.fromkeys(_normalize_host(h) for h in (policy_allowed_hosts or ()) if _normalize_host(h))
        )
        cache_key = (sig, norm_policy)
        with self._lock:
            existing = self._proxies.get(cache_key)
            if existing is not None and existing.url:
                return (
                    existing.url,
                    existing.broker,
                    existing.ca_cert_path,
                    existing.ca_startup_env_values,
                )
            loop = self._ensure_loop_locked()
            # Cap cached proxies to prevent unbounded loopback socket accumulation.
            if len(self._proxies) >= 16:
                oldest_key = next(iter(self._proxies))
                oldest = self._proxies.pop(oldest_key)
                try:
                    asyncio.run_coroutine_threadsafe(oldest.aclose(), loop).result(timeout=1.0)
                except Exception:
                    pass
            open_non_credential = not bool(norm_policy)
            allowed_hosts = (
                tuple(dict.fromkeys((*norm_policy, *broker.all_allowed_hosts)))
                if norm_policy
                else broker.all_allowed_hosts
            )
            proxy = CredentialMaskingHttpProxy(
                broker,
                allowed_hosts=allowed_hosts,
                open_non_credential_hosts=open_non_credential,
                enable_https_mitm=True,
            )
            future = asyncio.run_coroutine_threadsafe(proxy.start(), loop)
            try:
                url = future.result(timeout=3.0)
            except Exception:
                future.cancel()
                try:
                    asyncio.run_coroutine_threadsafe(proxy.aclose(), loop).result(timeout=1.0)
                except Exception:
                    pass
                return "", broker, "", {}
            self._proxies[cache_key] = proxy
            return url, proxy.broker, proxy.ca_cert_path, proxy.ca_startup_env_values

    def ensure_proxy_session(
        self,
        broker: CredentialBroker,
        *,
        policy_allowed_hosts: Sequence[str] | None = None,
    ) -> tuple[str, CredentialBroker, str]:
        url, bound_broker, ca_cert_path, _ca_startup_env = self.ensure_proxy_session_with_ca_env(
            broker, policy_allowed_hosts=policy_allowed_hosts
        )
        return url, bound_broker, ca_cert_path

    def ensure_proxy(self, broker: CredentialBroker) -> str:
        url, _bound, _ca = self.ensure_proxy_session(broker)
        return url

    def shutdown(self) -> None:
        with self._lock:
            loop = self._loop
            thread = self._thread
            proxies = list(self._proxies.values())
            self._proxies.clear()
            self._loop = None
            self._thread = None
        if loop is not None and not loop.is_closed():
            for proxy in proxies:
                try:
                    asyncio.run_coroutine_threadsafe(proxy.aclose(), loop).result(timeout=1.0)
                except Exception:
                    pass
            try:
                loop.call_soon_threadsafe(loop.stop)
            except Exception:
                pass
            if thread is not None and thread is not threading.current_thread():
                thread.join(timeout=2.0)
            if not loop.is_running() and not loop.is_closed():
                try:
                    loop.close()
                except Exception:
                    pass


_PROXY_RUNTIME = _CredentialProxyRuntime()
atexit.register(_PROXY_RUNTIME.shutdown)


def ensure_credential_masking_proxy_session(
    broker: CredentialBroker,
    *,
    policy_allowed_hosts: Sequence[str] | None = None,
) -> tuple[str, CredentialBroker, str]:
    """Start (or reuse) a loopback proxy and return `(url, bound_broker, ca_cert_path)`."""
    return _PROXY_RUNTIME.ensure_proxy_session(broker, policy_allowed_hosts=policy_allowed_hosts)


def ensure_credential_masking_proxy_session_with_ca_env(
    broker: CredentialBroker,
    *,
    policy_allowed_hosts: Sequence[str] | None = None,
) -> tuple[str, CredentialBroker, str, dict[str, str]]:
    """Start (or reuse) a loopback proxy and return `(url, bound_broker, ca_cert_path, ca_startup_env_values)`."""
    return _PROXY_RUNTIME.ensure_proxy_session_with_ca_env(
        broker, policy_allowed_hosts=policy_allowed_hosts
    )


def ensure_credential_masking_proxy(broker: CredentialBroker) -> str:
    """Start (or reuse) a loopback CredentialMaskingHttpProxy for `broker` and return its URL."""
    return _PROXY_RUNTIME.ensure_proxy(broker)


def prepare_masked_process_env(
    env: Mapping[str, str],
    *,
    broker: CredentialBroker,
    proxy_url: str = "",
    socks_proxy_url: str = "",
    ca_cert_path: str = "",
    ca_startup_env_values: Mapping[str, str] | None = None,
    mask_inherited: bool = False,
    allow_local_binding: bool | None = None,
    require_proxy: bool = False,
) -> dict[str, str]:
    """Return a child process environment with credentials replaced by dummy placeholders.

    Propagates managed proxy env vars aligned with
    `codex-rs/network-proxy/src/proxy.rs:609-880` (`apply_proxy_env_overrides`):
    - HTTP/HTTPS/WS/WSS/tool proxy keys + lowercase variants -> `proxy_url`
    - ALL_PROXY/all_proxy/FTP_PROXY/ftp_proxy -> `socks_proxy_url` if set, else `proxy_url`
    - NO_PROXY keys: `""` when `allow_local_binding is False`, else merged loopback defaults
    - Fails closed with `ValueError` when `require_proxy=True` and `proxy_url` is missing
      or when an explicitly supplied proxy endpoint URL is malformed.
    """
    masked = broker.mask_environment(env)
    if mask_inherited:
        for env_var, dummy in broker.dummy_tokens.items():
            if env_var not in masked and os.environ.get(env_var):
                masked[env_var] = dummy
    if require_proxy and not str(proxy_url or "").strip():
        raise ValueError("Managed credential proxy URL is required but missing")
    validated_socks = (
        _validate_proxy_endpoint(
            socks_proxy_url,
            allowed_schemes=frozenset({"socks5", "socks5h", "socks4", "socks4a", "http", "https"}),
            label="SOCKS proxy",
        )
        if socks_proxy_url
        else ""
    )
    validated_http = (
        _validate_proxy_endpoint(
            proxy_url,
            allowed_schemes=frozenset({"http", "https"}),
            label="HTTP proxy",
        )
        if proxy_url
        else ""
    )
    if validated_http:
        for key in (*_HTTP_PROXY_ENV_KEYS, *_WEBSOCKET_PROXY_ENV_KEYS):
            masked[key] = validated_http
        if allow_local_binding is False:
            resolved_no_proxy = ""
        else:
            existing_no_proxy = (
                masked.get("NO_PROXY")
                or masked.get("no_proxy")
                or os.environ.get("NO_PROXY")
                or os.environ.get("no_proxy")
                or ""
            )
            resolved_no_proxy = _merge_no_proxy(existing_no_proxy)
        for no_proxy_key in _NO_PROXY_ENV_KEYS:
            masked[no_proxy_key] = resolved_no_proxy
        masked["ELECTRON_GET_USE_PROXY"] = "true"
        masked["NODE_USE_ENV_PROXY"] = "1"
        if allow_local_binding is not None:
            masked["CODEX_NETWORK_ALLOW_LOCAL_BINDING"] = "1" if allow_local_binding else "0"
        if ca_cert_path:
            # Aligned with codex-rs/network-proxy/src/proxy.rs:862-883:
            # replace startup/empty CA env values with the managed trust bundle,
            # while preserving distinct non-empty command-scoped overrides.
            startup_ca_values: Mapping[str, str] = (
                ca_startup_env_values
                if ca_startup_env_values is not None
                else (
                    {
                        key: value
                        for key in _CUSTOM_CA_ENV_KEYS
                        if (value := os.environ.get(key))
                    }
                    if mask_inherited
                    else {}
                )
            )
            for ca_key in _CUSTOM_CA_ENV_KEYS:
                existing_ca = masked.get(ca_key)
                if (
                    existing_ca
                    and existing_ca != ca_cert_path
                    and startup_ca_values.get(ca_key) != existing_ca
                ):
                    continue
                masked[ca_key] = ca_cert_path
    if validated_http or validated_socks:
        validated_all = validated_socks or validated_http
        for key in (*_ALL_PROXY_ENV_KEYS, *_FTP_PROXY_ENV_KEYS):
            masked[key] = validated_all
    if validated_socks and sys.platform == "darwin":
        socks_addr = _format_socks_addr_for_nc(validated_socks)
        if socks_addr is not None:
            existing_ssh = masked.get(GIT_SSH_COMMAND_ENV_KEY)
            if existing_ssh is None and mask_inherited:
                existing_ssh = os.environ.get(GIT_SSH_COMMAND_ENV_KEY)
                if existing_ssh is not None and not _is_codex_proxy_git_ssh_command(existing_ssh):
                    masked[GIT_SSH_COMMAND_ENV_KEY] = existing_ssh
            # Preserve existing non-Codex SSH wrappers (e.g. Secretive/Teleport)
            # while refreshing stale Codex fallback wrappers (proxy.rs:846-860).
            if existing_ssh is None or _is_codex_proxy_git_ssh_command(existing_ssh):
                masked[GIT_SSH_COMMAND_ENV_KEY] = _codex_proxy_git_ssh_command(socks_addr)
    return masked
