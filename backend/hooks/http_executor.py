from __future__ import annotations

import asyncio
import ipaddress
import os
import re
import socket
import urllib.request
from dataclasses import dataclass
from typing import Any, Mapping
from urllib.parse import urlsplit

import httpcore
import httpx

from backend.application_network import (
    ApplicationNetworkDenied,
    application_http_ssl_context,
    application_network_policy,
)

_ENV_REFERENCE_RE = re.compile(r"\$\{([A-Z_][A-Z0-9_]*)\}|\$([A-Z_][A-Z0-9_]*)")
_CGNAT_NETWORK = ipaddress.ip_network("100.64.0.0/10")
_BLOCKED_METADATA_HOSTS = frozenset({
    "metadata.google.internal",
    "metadata.goog",
    "metadata.azure.internal",
    "metadata.aws.internal",
    "instance-data",
})
MAX_HTTP_HOOK_RESPONSE_BYTES = 8 * 1024 * 1024


@dataclass(frozen=True)
class HttpHookResponse:
    ok: bool
    body: str = ""
    status_code: int | None = None
    error: str = ""
    aborted: bool = False


def _wildcard_regex(pattern: str, *, star_pattern: str) -> re.Pattern[str]:
    return re.compile("^" + re.escape(pattern).replace(r"\*", star_pattern) + "$")


def _split_pattern_authority(authority: str) -> tuple[str, str | None]:
    if authority.startswith("["):
        end = authority.find("]")
        if end >= 0:
            host = authority[: end + 1]
            rest = authority[end + 1 :]
            if rest.startswith(":"):
                return host.lower(), rest[1:]
            return host.lower(), None
    if ":" in authority:
        host, port = authority.rsplit(":", 1)
        return host.lower(), port
    return authority.lower(), None


def url_matches_pattern(url: str, pattern: str) -> bool:
    """Match a hook URL against an allowlist pattern without letting `*` cross authority boundaries."""
    raw_url = str(url or "").strip()
    raw_pattern = str(pattern or "").strip()
    if not raw_url or not raw_pattern:
        return False
    parsed_url = urlsplit(raw_url)
    if parsed_url.scheme not in {"http", "https"} or not parsed_url.hostname:
        return False
    # Never allow URL userinfo (user:pass@host) to match any allowlist pattern.
    if parsed_url.username is not None or parsed_url.password is not None:
        return False
    if "://" not in raw_pattern:
        return False
    pat_scheme, pat_rest = raw_pattern.split("://", 1)
    if "/" in pat_rest:
        pat_authority, pat_tail = pat_rest.split("/", 1)
        pat_path = "/" + pat_tail
    else:
        pat_authority, pat_path = pat_rest, ""
    if "@" in pat_authority:
        return False
    if _wildcard_regex(pat_scheme.lower(), star_pattern=r"[a-z0-9+.-]*").fullmatch(parsed_url.scheme) is None:
        return False

    pat_host, pat_port = _split_pattern_authority(pat_authority)
    url_host = (
        f"[{parsed_url.hostname.lower()}]"
        if ":" in parsed_url.hostname and not parsed_url.hostname.startswith("[")
        else parsed_url.hostname.lower()
    )
    # `*` in host cannot match `/`, `@`, `:`, `?`, or `#`.
    if _wildcard_regex(pat_host, star_pattern=r"[^/@:?#]*").fullmatch(url_host) is None:
        return False

    url_port = parsed_url.port
    default_port = 443 if parsed_url.scheme == "https" else 80
    if pat_port is not None:
        effective_port = str(url_port if url_port is not None else default_port)
        if _wildcard_regex(pat_port, star_pattern=r"[0-9]*").fullmatch(effective_port) is None:
            return False
    elif url_port is not None and url_port != default_port:
        return False

    url_path = parsed_url.path or ""
    if parsed_url.query:
        url_path += "?" + parsed_url.query
    if parsed_url.fragment:
        url_path += "#" + parsed_url.fragment
    if not pat_path:
        return url_path in {"", "/"}
    return _wildcard_regex(pat_path, star_pattern=r".*").fullmatch(url_path) is not None


def interpolate_header_value(
    value: str,
    *,
    allowed_env_vars: set[str],
) -> str:
    def replace(match: re.Match[str]) -> str:
        name = match.group(1) or match.group(2) or ""
        return os.environ.get(name, "") if name in allowed_env_vars else ""

    return _ENV_REFERENCE_RE.sub(replace, value).replace("\r", "").replace("\n", "").replace("\x00", "")


def _check_literal_or_metadata_target(hostname: str) -> str | None:
    """Block literal private/CGNAT/link-local/metadata IPs and cloud metadata hostnames even in proxy mode."""
    cleaned = hostname.strip("[]").rstrip(".").lower()
    if not cleaned:
        return "HTTP hook target hostname is empty"
    if cleaned in _BLOCKED_METADATA_HOSTS:
        return f"HTTP hook target resolves to a blocked metadata host: {cleaned}"
    try:
        literal = ipaddress.ip_address(cleaned)
    except ValueError:
        return None
    if _forbidden_target(literal):
        return f"HTTP hook target resolves to a blocked address: {literal}"
    return None


async def execute_http_hook(
    *,
    url: str,
    json_input: str,
    headers: Mapping[str, str] | None,
    hook_allowed_env_vars: tuple[str, ...],
    policy_allowed_urls: tuple[str, ...] | None,
    policy_allowed_env_vars: tuple[str, ...] | None,
    timeout: float,
    sandbox_policy: Any | None = None,
    max_response_bytes: int = MAX_HTTP_HOOK_RESPONSE_BYTES,
) -> HttpHookResponse:
    if sandbox_policy is not None and not bool(
        getattr(sandbox_policy, "allow_network", False)
    ):
        return HttpHookResponse(
            False,
            status_code=126,
            error="HTTP hook blocked by the active turn sandbox network policy",
        )
    parsed = urlsplit(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return HttpHookResponse(False, error=f"HTTP hook URL must use http or https: {url}")
    if parsed.username is not None or parsed.password is not None:
        return HttpHookResponse(
            False,
            error="HTTP hook URL must not contain userinfo credentials",
        )
    if policy_allowed_urls is not None and not any(
        url_matches_pattern(url, pattern) for pattern in policy_allowed_urls
    ):
        return HttpHookResponse(
            False,
            error=(
                f"HTTP hook blocked: {url} does not match any pattern in "
                "allowed_http_hook_urls"
            ),
        )

    blocked_target = _check_literal_or_metadata_target(parsed.hostname)
    if blocked_target is not None:
        return HttpHookResponse(False, error=blocked_target)

    network_policy = application_network_policy()
    try:
        permit = network_policy.acquire(url)
    except ApplicationNetworkDenied as exc:
        return HttpHookResponse(
            False,
            status_code=126,
            error=f"HTTP hook blocked by application network policy: {exc}",
        )

    effective_env = set(hook_allowed_env_vars)
    if policy_allowed_env_vars is not None:
        effective_env.intersection_update(policy_allowed_env_vars)
    request_headers = {"Content-Type": "application/json"}
    for name, value in (headers or {}).items():
        request_headers[str(name)] = interpolate_header_value(
            str(value),
            allowed_env_vars=effective_env,
        )

    ssl_context = application_http_ssl_context()
    proxy_url = _proxy_for_url(url)
    transport: httpx.AsyncBaseTransport
    if proxy_url:
        # Target literal IP / metadata host checks already ran above. Use the
        # application's enterprise CA SSL context on proxied requests too.
        transport = httpx.AsyncHTTPTransport(
            proxy=proxy_url,
            verify=ssl_context,
            trust_env=False,
        )
    else:
        transport = _GuardedAsyncHTTPTransport(ssl_context=ssl_context)

    response_cap = max(1, int(max_response_bytes))

    async def _send_bounded() -> HttpHookResponse:
        async with httpx.AsyncClient(
            transport=transport,
            timeout=httpx.Timeout(timeout),
            follow_redirects=False,
            trust_env=False,
        ) as client:
            async with client.stream(
                "POST",
                url,
                content=json_input.encode("utf-8"),
                headers=request_headers,
            ) as response:
                chunks = bytearray()
                async for chunk in response.aiter_bytes():
                    permit.check()
                    if len(chunks) + len(chunk) > response_cap:
                        return HttpHookResponse(
                            False,
                            status_code=response.status_code,
                            error=(
                                f"HTTP hook response exceeded maximum allowed size "
                                f"({response_cap} bytes)"
                            ),
                        )
                    chunks.extend(chunk)
                encoding = response.encoding or "utf-8"
                body = bytes(chunks).decode(encoding, errors="replace")
                status_code = response.status_code
                return HttpHookResponse(
                    200 <= status_code < 300,
                    body=body,
                    status_code=status_code,
                    error=(
                        ""
                        if 200 <= status_code < 300
                        else f"HTTP {status_code} from {url}"
                    ),
                )

    try:
        return await permit.run(_send_bounded)
    except asyncio.CancelledError:
        raise
    except ApplicationNetworkDenied as exc:
        return HttpHookResponse(
            False,
            status_code=126,
            error=f"HTTP hook blocked by application network policy: {exc}",
        )
    except (httpx.TimeoutException, TimeoutError):
        return HttpHookResponse(False, error=f"HTTP hook timed out after {timeout}s", aborted=True)
    except Exception as exc:
        return HttpHookResponse(False, error=f"HTTP hook request failed: {exc}")


class _GuardedAsyncHTTPTransport(httpx.AsyncHTTPTransport):
    def __init__(self, *, ssl_context: Any | None = None) -> None:
        super().__init__(trust_env=False, http1=True, http2=False, retries=0)
        self._pool = httpcore.AsyncConnectionPool(
            ssl_context=ssl_context if ssl_context is not None else application_http_ssl_context(),
            max_connections=20,
            max_keepalive_connections=0,
            http1=True,
            http2=False,
            retries=0,
            network_backend=_SSRFGuardedNetworkBackend(),
        )


class _SSRFGuardedNetworkBackend(httpcore.AsyncNetworkBackend):
    def __init__(self) -> None:
        self._backend = httpcore.AnyIOBackend()

    async def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options=None,
    ):
        addresses = await _resolve_safe_addresses(host, port)
        last_error: Exception | None = None
        for address in addresses:
            try:
                return await self._backend.connect_tcp(
                    address,
                    port,
                    timeout=timeout,
                    local_address=local_address,
                    socket_options=socket_options,
                )
            except (httpcore.ConnectError, httpcore.ConnectTimeout, OSError) as exc:
                last_error = exc
        if last_error is not None:
            raise last_error
        raise httpcore.ConnectError(f"No safe address resolved for {host}")

    async def connect_unix_socket(self, path: str, timeout: float | None = None, socket_options=None):
        return await self._backend.connect_unix_socket(
            path,
            timeout=timeout,
            socket_options=socket_options,
        )

    async def sleep(self, seconds: float) -> None:
        await self._backend.sleep(seconds)


async def _resolve_safe_addresses(host: str, port: int) -> tuple[str, ...]:
    cleaned = host.strip("[]").rstrip(".").lower()
    if cleaned in _BLOCKED_METADATA_HOSTS:
        raise httpcore.ConnectError(f"HTTP hook target resolves to a blocked metadata host: {cleaned}")
    try:
        literal = ipaddress.ip_address(cleaned)
        addresses = [literal]
    except ValueError:
        records = await asyncio.to_thread(
            socket.getaddrinfo,
            host,
            port,
            type=socket.SOCK_STREAM,
        )
        addresses = []
        for record in records:
            value = ipaddress.ip_address(record[4][0])
            if value not in addresses:
                addresses.append(value)
    if not addresses:
        raise httpcore.ConnectError(f"DNS returned no addresses for {host}")
    forbidden = [address for address in addresses if _forbidden_target(address)]
    if forbidden:
        values = ", ".join(str(address) for address in forbidden)
        raise httpcore.ConnectError(f"HTTP hook target resolves to a blocked address: {values}")
    return tuple(str(address) for address in addresses)


def _forbidden_target(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        address = address.ipv4_mapped
    if address.is_loopback:
        return False
    if isinstance(address, ipaddress.IPv4Address) and address in _CGNAT_NETWORK:
        return True
    return any(
        (
            address.is_private,
            address.is_link_local,
            address.is_multicast,
            address.is_reserved,
            address.is_unspecified,
        )
    )


def _proxy_for_url(url: str) -> str | None:
    parsed = urlsplit(url)
    # Honor environment proxies only. urllib's getproxies() on
    # Windows merges WinInet registry settings, and proxy_bypass() consults
    # the registry too — a machine-wide proxy would then route hook fetches
    # outside the SSRF-guarded transport without any env opt-in.
    proxies = urllib.request.getproxies_environment()
    no_proxy = (
        os.environ.get("NO_PROXY")
        or os.environ.get("no_proxy")
        or str(proxies.get("no") or proxies.get("no_proxy") or "")
    )
    port = parsed.port
    if port is None:
        port = {"http": 80, "https": 443}.get(parsed.scheme)
    if _host_matches_no_proxy(parsed.hostname, port, no_proxy):
        return None
    value = proxies.get(parsed.scheme) or proxies.get("all")
    return str(value) if value else None


def _host_matches_no_proxy(host: str, port: int | None, raw: str) -> bool:
    """Implement the environment NO_PROXY contract without registry lookup."""
    host = host.strip("[]").rstrip(".").lower()
    if not host or not raw:
        return False
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        address = None
    for token in raw.split(","):
        item = token.strip().lower()
        if not item:
            continue
        if item == "*":
            return True
        if item.startswith("."):
            item = item[1:]
        token_host, sep, token_port = item.rpartition(":")
        if sep and token_host and token_port.isdigit() and (item.count(":") == 1 or token_host.endswith("]")):
            if port is None or int(token_port) != port:
                continue
            item = token_host
        item = item.strip("[]")
        try:
            if address is not None and address in ipaddress.ip_network(item, strict=False):
                return True
        except ValueError:
            pass
        if item == host or host.endswith("." + item):
            return True
    return False
