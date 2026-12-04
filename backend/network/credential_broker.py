"""Outbound credential masking broker and host-allowlisted HTTP proxy."""

from __future__ import annotations

import asyncio
import atexit
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import ipaddress
import os
import secrets
import socket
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
    return bool(
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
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


def _dns_resolves_to_forbidden_ip(host: str, port: int = 443) -> bool:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError:
        return False
    for info in infos:
        sockaddr = info[4]
        if not sockaddr:
            continue
        raw_ip = str(sockaddr[0]).split("%", 1)[0]
        try:
            ip_obj = ipaddress.ip_address(raw_ip)
        except ValueError:
            return True
        if _is_forbidden_ip_address(ip_obj):
            return True
    return False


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


class CredentialMaskingHttpProxy:
    """Lightweight loopback HTTP proxy enforcing CredentialBroker & destination allowlist rules."""

    def __init__(
        self,
        broker: CredentialBroker,
        *,
        host: str = "127.0.0.1",
        port: int = 0,
        transport: httpx.AsyncBaseTransport | None = None,
        allowed_hosts: Sequence[str] | None = None,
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
        self._server: asyncio.AbstractServer | None = None
        self._audit: list[dict[str, Any]] = []
        self._bound_port: int = 0

    @property
    def url(self) -> str:
        if not self._bound_port:
            return ""
        return f"http://{self._host}:{self._bound_port}"

    @property
    def audit_log(self) -> list[dict[str, Any]]:
        return list(self._audit)

    def _destination_allowed(self, host: str, port: int) -> tuple[bool, str]:
        norm_host = _normalize_host(host)
        if not norm_host or _is_forbidden_hostname(norm_host):
            return False, "forbidden_private_or_ip_host"
        if not host_matches_allowlist(norm_host, self._allowed_hosts):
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

        if port not in _ALLOWED_CONNECT_PORTS:
            self._audit.append(
                {
                    "action": "blocked_connect",
                    "host": _normalize_host(host),
                    "port": port,
                    "reason": "disallowed_port",
                }
            )
            await self._write_error(client_writer, "403 Forbidden", b"CONNECT port is not permitted.")
            return

        allowed, reason = self._destination_allowed(host, port)
        if not allowed:
            self._audit.append(
                {
                    "action": "blocked_connect",
                    "host": _normalize_host(host),
                    "port": port,
                    "reason": reason,
                }
            )
            await self._write_error(client_writer, "403 Forbidden", f"CONNECT destination blocked: {reason}".encode("utf-8"))
            return

        try:
            upstream_reader, upstream_writer = await asyncio.wait_for(
                asyncio.open_connection(host, port),
                timeout=10.0,
            )
        except Exception as exc:
            err_msg = self._broker.scrub_text(str(exc)).encode("utf-8")
            await self._write_error(client_writer, "502 Bad Gateway", err_msg)
            return

        self._audit.append(
            {
                "action": "connect_tunnel_allowed",
                "host": _normalize_host(host),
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
        self._server = await asyncio.start_server(
            self._handle_client, self._host, self._requested_port
        )
        sockets = self._server.sockets or []
        if sockets:
            self._bound_port = int(sockets[0].getsockname()[1])
        return self.url

    async def aclose(self) -> None:
        if self._server is None:
            return
        self._server.close()
        await self._server.wait_closed()
        self._server = None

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

        allowed, reason = self._destination_allowed(target_host, target_port)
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

        req_headers: dict[str, str] = {}
        content_length = 0
        for line in lines[1:]:
            if not line or ":" not in line:
                continue
            name, value = line.split(":", 1)
            k = name.strip()
            v = value.strip()
            if k.lower() in {"host", "proxy-connection", "connection"}:
                continue
            if k.lower() == "content-length":
                try:
                    content_length = max(0, int(v))
                except ValueError:
                    content_length = 0
            req_headers[k] = v

        body = b""
        if content_length > 0:
            body = await asyncio.wait_for(reader.readexactly(content_length), timeout=10.0)

        injected_headers, events = self._broker.inject_outbound_headers(target, req_headers)
        self._audit.extend(events)

        try:
            async with httpx.AsyncClient(
                follow_redirects=False,
                trust_env=False,
                transport=self._transport,
                timeout=15.0,
            ) as client:
                resp = await client.request(
                    method,
                    target,
                    headers=injected_headers,
                    content=body,
                )
            resp_body = resp.content
            content_type = resp.headers.get("content-type", "")
            if "text" in content_type or "json" in content_type or not content_type:
                scrubbed = self._broker.scrub_text(resp_body.decode("utf-8", errors="replace"))
                resp_body = scrubbed.encode("utf-8")
            status_line = f"HTTP/1.1 {resp.status_code} {resp.reason_phrase or 'OK'}\r\n"
            header_lines = [
                f"Content-Length: {len(resp_body)}\r\n",
                "Connection: close\r\n",
            ]
            if content_type:
                header_lines.append(f"Content-Type: {content_type}\r\n")
            writer.write((status_line + "".join(header_lines) + "\r\n").encode("latin-1") + resp_body)
            await writer.drain()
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
    """Read allowed hosts from real `ApplicationNetworkPolicy` / `DestinationPolicy` or config fallback."""
    net_policy = getattr(config, "application_network_policy", None)
    hosts: list[str] = []
    if net_policy is not None:
        controller = getattr(net_policy, "controller", None)
        dest_policy = getattr(controller, "destination_policy", None) if controller is not None else None
        if dest_policy is not None and getattr(dest_policy, "allowed_hosts", None):
            hosts.extend(str(h) for h in dest_policy.allowed_hosts if h)
        elif getattr(net_policy, "allowed_hosts", None):
            hosts.extend(str(h) for h in net_policy.allowed_hosts if h)
        elif getattr(net_policy, "allowed_domains", None):
            hosts.extend(str(h) for h in net_policy.allowed_domains if h)

    if not hosts:
        stack = getattr(config, "config_layer_stack", None)
        requirements = getattr(stack, "requirements", None) if stack is not None else None
        if requirements is not None:
            dest_policy = getattr(requirements, "application_network_policy", None)
            if dest_policy is not None and getattr(dest_policy, "allowed_hosts", None):
                hosts.extend(str(h) for h in dest_policy.allowed_hosts if h)
            net_constraints = getattr(requirements, "network_constraints", None)
            if isinstance(net_constraints, Mapping):
                raw_allowed = net_constraints.get("allowed_domains")
                if isinstance(raw_allowed, Sequence) and not isinstance(raw_allowed, (str, bytes)):
                    hosts.extend(str(h) for h in raw_allowed if h)
                domains_map = net_constraints.get("domains")
                if isinstance(domains_map, Mapping):
                    hosts.extend(str(k) for k, v in domains_map.items() if str(v).lower() == "allow")

    return tuple(dict.fromkeys(_normalize_host(h) for h in hosts if _normalize_host(h)))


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
    effective_env: dict[str, str] = dict(os.environ) if inherit_os_env else {}
    for k, v in env.items():
        if v is not None:
            effective_env[str(k)] = str(v)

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

    def ensure_proxy(self, broker: CredentialBroker) -> str:
        sig = broker.signature
        if not sig:
            return ""
        with self._lock:
            existing = self._proxies.get(sig)
            if existing is not None and existing.url:
                return existing.url
            loop = self._ensure_loop_locked()
            # Cap cached proxies to prevent unbounded loopback socket accumulation.
            if len(self._proxies) >= 16:
                oldest_key = next(iter(self._proxies))
                oldest = self._proxies.pop(oldest_key)
                try:
                    asyncio.run_coroutine_threadsafe(oldest.aclose(), loop).result(timeout=1.0)
                except Exception:
                    pass
            proxy = CredentialMaskingHttpProxy(broker)
            try:
                url = asyncio.run_coroutine_threadsafe(proxy.start(), loop).result(timeout=2.0)
            except Exception:
                return ""
            self._proxies[sig] = proxy
            return url

    def shutdown(self) -> None:
        with self._lock:
            loop = self._loop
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


_PROXY_RUNTIME = _CredentialProxyRuntime()
atexit.register(_PROXY_RUNTIME.shutdown)


def ensure_credential_masking_proxy(broker: CredentialBroker) -> str:
    """Start (or reuse) a loopback CredentialMaskingHttpProxy for `broker` and return its URL."""
    return _PROXY_RUNTIME.ensure_proxy(broker)


def prepare_masked_process_env(
    env: Mapping[str, str],
    *,
    broker: CredentialBroker,
    proxy_url: str = "",
    mask_inherited: bool = False,
) -> dict[str, str]:
    """Return a child process environment with credentials replaced by dummy placeholders."""
    masked = broker.mask_environment(env)
    if mask_inherited:
        for env_var, dummy in broker.dummy_tokens.items():
            if env_var not in masked and os.environ.get(env_var):
                masked[env_var] = dummy
    if proxy_url:
        masked["HTTP_PROXY"] = proxy_url
        masked["HTTPS_PROXY"] = proxy_url
        masked["http_proxy"] = proxy_url
        masked["https_proxy"] = proxy_url
    return masked
