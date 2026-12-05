"""Shared per-provider proxy resolution for diagnostics and runtime adapters."""

from __future__ import annotations

import fnmatch
import ipaddress
import os
import subprocess
import sys
import threading
import time
import urllib.request
from typing import Callable
from urllib.parse import urlparse


PROVIDER_PROXY_MODES = frozenset({"inherit", "direct"})
_SYSTEM_PROXY_CACHE_TTL_SECONDS = 60.0
_SYSTEM_PROXY_CACHE_LOCK = threading.Lock()
_SYSTEM_PROXY_CACHE: dict[str, tuple[float, dict[str, object]]] = {}


def normalize_provider_proxy_mode(value: object, default: str = "inherit") -> str:
    normalized_default = str(default or "inherit").strip().lower()
    if normalized_default not in PROVIDER_PROXY_MODES:
        normalized_default = "inherit"
    mode = str(value if value is not None else normalized_default).strip().lower()
    return mode if mode in PROVIDER_PROXY_MODES else normalized_default


def normalize_proxy_url(raw_url: object, *, default_scheme: str = "http") -> str:
    """Normalize a proxy URL, prepending ``default_scheme://`` for bare ``host:port``."""
    value = str(raw_url or "").strip()
    if not value:
        return ""
    if "://" not in value:
        value = f"{default_scheme}://{value}"
    parsed = urlparse(value)
    if not parsed.scheme or not parsed.hostname:
        return ""
    return value


def _parse_ip(raw: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    cleaned = raw.strip().strip("[]")
    if "%" in cleaned:
        cleaned = cleaned.split("%", 1)[0]
    try:
        return ipaddress.ip_address(cleaned)
    except ValueError:
        return None


def _wildcard_host_match(host: str, pattern: str) -> bool:
    """Match arbitrary ``*`` wildcards against a normalized hostname (Codex ``wildcard_host_match``)."""
    if not pattern:
        return False
    if "*" in pattern:
        return fnmatch.fnmatchcase(host, pattern)
    return host == pattern or host.endswith(f".{pattern}")


def host_matches_no_proxy(host: str, port: int | None, no_proxy: str) -> bool:
    """Match conventional NO_PROXY entries, CIDR ranges, canonical IPv6, and arbitrary wildcards."""

    normalized_host = str(host or "").strip().lower().strip("[]").rstrip(".")
    if not normalized_host:
        return False
    host_ip = _parse_ip(normalized_host)

    for raw_entry in str(no_proxy or "").replace(";", ",").split(","):
        entry = raw_entry.strip().lower()
        if not entry:
            continue
        if entry == "*":
            return True
        if entry == "<local>":
            if "." not in normalized_host and ":" not in normalized_host:
                return True
            if normalized_host in {"localhost", "127.0.0.1", "::1"}:
                return True
            continue

        entry_host = entry
        entry_port: int | None = None
        if "://" in entry:
            parsed_entry = urlparse(entry)
            entry_host = str(parsed_entry.hostname or "")
            try:
                entry_port = parsed_entry.port
            except ValueError:
                continue
        elif entry.startswith("["):
            closing_bracket = entry.find("]")
            if closing_bracket < 0:
                continue
            entry_host = entry[1:closing_bracket]
            remainder = entry[closing_bracket + 1 :]
            if remainder:
                if not remainder.startswith(":") or not remainder[1:].isdigit():
                    continue
                entry_port = int(remainder[1:])
        elif "/" not in entry and entry.count(":") == 1:
            candidate_host, candidate_port = entry.rsplit(":", 1)
            if candidate_port.isdigit():
                entry_host = candidate_host
                entry_port = int(candidate_port)

        if entry_port is not None and entry_port != port:
            continue

        # CIDR network matching (e.g. 10.0.0.0/8, 127.0.0.0/8, 169.254/16, fc00::/7)
        if "/" in entry_host:
            if host_ip is None:
                continue
            cidr_text = entry_host
            # Support macOS shorthand like "169.254/16" -> "169.254.0.0/16"
            net_part, _, prefix_part = cidr_text.partition("/")
            if ":" not in net_part and net_part.count(".") < 3:
                octets = [part for part in net_part.split(".") if part]
                if octets and all(part.isdigit() for part in octets):
                    net_part = ".".join(octets + ["0"] * (4 - len(octets)))
                    cidr_text = f"{net_part}/{prefix_part}"
            try:
                network = ipaddress.ip_network(cidr_text, strict=False)
            except ValueError:
                continue
            if host_ip.version == network.version and host_ip in network:
                return True
            continue

        # Canonical IPv4 / IPv6 matching (e.g. 0:0:0:0:0:0:0:1 == ::1)
        entry_ip = _parse_ip(entry_host)
        if entry_ip is not None:
            if host_ip is not None and host_ip == entry_ip:
                return True
            continue

        raw_pattern = entry_host.strip("[]").rstrip(".")
        if raw_pattern.startswith("."):
            suffix = raw_pattern.lstrip(".")
            if suffix and (normalized_host == suffix or normalized_host.endswith(f".{suffix}")):
                return True
            continue
        if raw_pattern.startswith("*.") and "*" not in raw_pattern[2:]:
            suffix = raw_pattern[2:]
            if suffix and (normalized_host == suffix or normalized_host.endswith(f".{suffix}")):
                return True
            continue
        if _wildcard_host_match(normalized_host, raw_pattern):
            return True
    return False


def clear_system_proxy_cache() -> None:
    """Clear the cached OS system/PAC proxy snapshot."""
    with _SYSTEM_PROXY_CACHE_LOCK:
        _SYSTEM_PROXY_CACHE.clear()


def _system_proxy_disabled_by_env() -> bool:
    return os.getenv("MINICODE_DISABLE_SYSTEM_PROXY", "").strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }


def _parse_scutil_proxy_output(output: str) -> dict[str, object]:
    """Parse ``scutil --proxy`` output into scheme proxies, exceptions, and PAC URL."""
    values: dict[str, str] = {}
    exceptions: list[str] = []
    in_exceptions = False
    for raw_line in output.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("ExceptionsList") and "{" in line:
            in_exceptions = True
            continue
        if in_exceptions:
            if line == "}":
                in_exceptions = False
                continue
            if ":" in line:
                _, _, exc_val = line.partition(":")
                cleaned = exc_val.strip()
                if cleaned:
                    exceptions.append(cleaned)
            continue
        if ":" in line:
            key, _, val = line.partition(":")
            values[key.strip()] = val.strip()

    proxies: dict[str, str] = {}
    if values.get("HTTPEnable") == "1" and values.get("HTTPProxy"):
        host = values["HTTPProxy"]
        port = values.get("HTTPPort", "")
        proxies["http"] = normalize_proxy_url(f"{host}:{port}" if port else host, default_scheme="http")
    if values.get("HTTPSEnable") == "1" and values.get("HTTPSProxy"):
        host = values["HTTPSProxy"]
        port = values.get("HTTPSPort", "")
        proxies["https"] = normalize_proxy_url(f"{host}:{port}" if port else host, default_scheme="http")
    if values.get("SOCKSEnable") == "1" and values.get("SOCKSProxy"):
        host = values["SOCKSProxy"]
        port = values.get("SOCKSPort", "")
        proxies["socks"] = normalize_proxy_url(f"{host}:{port}" if port else host, default_scheme="socks5")

    pac_url = ""
    if values.get("ProxyAutoConfigEnable") == "1":
        pac_url = values.get("ProxyAutoConfigURLString", "").strip()

    return {
        "proxies": {k: v for k, v in proxies.items() if v},
        "exceptions": ",".join(exceptions),
        "pac_url": pac_url,
    }


def _read_os_system_proxy_snapshot() -> dict[str, object]:
    """Read OS system proxy configuration (macOS/Windows/fallback) with 60s TTL cache."""
    now = time.monotonic()
    with _SYSTEM_PROXY_CACHE_LOCK:
        cached = _SYSTEM_PROXY_CACHE.get("system")
        if cached is not None and (now - cached[0]) < _SYSTEM_PROXY_CACHE_TTL_SECONDS:
            return cached[1]

    snapshot: dict[str, object] = {"proxies": {}, "exceptions": "", "pac_url": ""}
    try:
        if sys.platform == "darwin":
            completed = subprocess.run(
                ["scutil", "--proxy"],
                capture_output=True,
                text=True,
                timeout=1.5,
                check=False,
            )
            if completed.returncode == 0 and completed.stdout:
                snapshot = _parse_scutil_proxy_output(completed.stdout)
            else:
                raw_proxies = urllib.request.getproxies_macosx_sysconf()
                snapshot["proxies"] = {
                    k.lower(): normalize_proxy_url(v, default_scheme="socks5" if k.lower().startswith("socks") else "http")
                    for k, v in (raw_proxies or {}).items()
                    if v
                }
        elif sys.platform == "win32":
            raw_proxies = urllib.request.getproxies_registry()  # type: ignore[attr-defined]
            snapshot["proxies"] = {
                k.lower(): normalize_proxy_url(v, default_scheme="socks5" if k.lower().startswith("socks") else "http")
                for k, v in (raw_proxies or {}).items()
                if v
            }
            try:
                import winreg  # type: ignore[import-not-found]

                with winreg.OpenKey(
                    winreg.HKEY_CURRENT_USER,
                    r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
                ) as key:
                    try:
                        override, _ = winreg.QueryValueEx(key, "ProxyOverride")
                        if isinstance(override, str):
                            snapshot["exceptions"] = override
                    except OSError:
                        pass
                    try:
                        pac, _ = winreg.QueryValueEx(key, "AutoConfigURL")
                        if isinstance(pac, str):
                            snapshot["pac_url"] = pac.strip()
                    except OSError:
                        pass
            except Exception:
                pass
    except Exception:
        snapshot = {"proxies": {}, "exceptions": "", "pac_url": ""}

    with _SYSTEM_PROXY_CACHE_LOCK:
        _SYSTEM_PROXY_CACHE["system"] = (now, snapshot)
    return snapshot


def _parse_pac_proxy_result(pac_result: str) -> str:
    """Select the first actionable proxy directive from a PAC result string."""
    for directive in str(pac_result or "").split(";"):
        parts = directive.strip().split()
        if not parts:
            continue
        kind = parts[0].upper()
        if kind == "DIRECT":
            return ""
        if len(parts) < 2:
            continue
        target = parts[1].strip()
        if kind in {"PROXY", "HTTP"}:
            return normalize_proxy_url(target, default_scheme="http")
        if kind == "HTTPS":
            return normalize_proxy_url(target, default_scheme="https")
        if kind in {"SOCKS", "SOCKS5", "SOCKS4"}:
            scheme = "socks4" if kind == "SOCKS4" else "socks5"
            return normalize_proxy_url(target, default_scheme=scheme)
    return ""


def _resolve_pac_proxy_url(pac_url: str) -> str:
    """Resolve a simple static PAC proxy directive with 60s caching and no JS eval."""
    cleaned = str(pac_url or "").strip()
    if not cleaned:
        return ""
    now = time.monotonic()
    cache_key = f"pac:{cleaned}"
    with _SYSTEM_PROXY_CACHE_LOCK:
        cached = _SYSTEM_PROXY_CACHE.get(cache_key)
        if cached is not None and (now - cached[0]) < _SYSTEM_PROXY_CACHE_TTL_SECONDS:
            return str(cached[1].get("url") or "")

    resolved = ""
    try:
        parsed = urlparse(cleaned)
        if parsed.scheme in {"http", "https"}:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(cleaned, timeout=1.5) as resp:
                body = resp.read(65536).decode("utf-8", errors="ignore")
        elif parsed.scheme == "file" and parsed.path:
            from pathlib import Path

            body = Path(parsed.path).read_text(encoding="utf-8", errors="ignore")[:65536]
        else:
            body = ""
        if body:
            import re

            match = re.search(
                r"""["']\s*((?:PROXY|HTTP|HTTPS|SOCKS5?|SOCKS4)\s+[^\s;"']+(?:\s*;\s*[^"']*)?)["']""",
                body,
                flags=re.IGNORECASE,
            )
            if match:
                resolved = _parse_pac_proxy_result(match.group(1))
    except Exception:
        resolved = ""

    with _SYSTEM_PROXY_CACHE_LOCK:
        _SYSTEM_PROXY_CACHE[cache_key] = (now, {"url": resolved})
    return resolved


def _discover_system_proxy(
    base_url: str,
    *,
    scheme: str,
    host: str,
    port: int | None,
) -> str:
    """Resolve an OS-configured system/PAC proxy for ``base_url`` (honoring bypass lists)."""
    if _system_proxy_disabled_by_env():
        return ""
    snapshot = _read_os_system_proxy_snapshot()
    exceptions = str(snapshot.get("exceptions") or "")
    if host and exceptions and host_matches_no_proxy(host, port, exceptions):
        return ""
    proxies = snapshot.get("proxies")
    if isinstance(proxies, dict) and proxies:
        if scheme == "wss":
            candidate = proxies.get("https") or proxies.get("http") or proxies.get("socks") or ""
        elif scheme == "https":
            candidate = proxies.get("https") or proxies.get("socks") or ""
        elif scheme in {"http", "ws"}:
            candidate = proxies.get("http") or proxies.get("socks") or ""
        else:
            candidate = proxies.get("socks") or proxies.get("https") or proxies.get("http") or ""
        normalized = normalize_proxy_url(candidate)
        if normalized:
            return normalized
    pac_url = str(snapshot.get("pac_url") or "").strip()
    if pac_url:
        return _resolve_pac_proxy_url(pac_url)
    return ""


def provider_proxy_url_for_base_url(
    base_url: str,
    *,
    proxy_mode: object = "inherit",
    system_proxy_resolver: Callable[..., str] | None = None,
) -> str:
    """Resolve one provider request to a proxy URL or an explicit direct path.

    Resolution is deterministic and shared by settings diagnostics and live
    adapters.  ``direct`` ignores every process/system proxy. ``inherit`` honors
    NO_PROXY first, then MiniCode's explicit LLM proxy, then conventional
    scheme-specific proxy variables (with ``wss://`` falling back through
    ``HTTPS_PROXY -> HTTP_PROXY -> ALL_PROXY`` per Codex ``outbound_proxy.rs``),
    and finally cached OS system proxy discovery. The returned URL is normalized
    and consumed with ``trust_env=False`` so httpx cannot silently re-apply a
    bypassed proxy or crash on scheme-less ``host:port`` values.
    """

    if normalize_provider_proxy_mode(proxy_mode) == "direct":
        return ""

    parsed = urlparse(str(base_url or ""))
    host = str(parsed.hostname or "").strip().lower()
    raw_scheme = parsed.scheme.lower()
    # WebSocket endpoints are HTTP-equivalent for default ports, while ``wss``
    # retains its HTTP_PROXY fallback matching Codex outbound_proxy.rs.
    scheme = {"ws": "http", "wss": "https"}.get(raw_scheme, raw_scheme)
    try:
        port = parsed.port
    except ValueError:
        port = None
    if port is None:
        if scheme == "https":
            port = 443
        elif scheme == "http":
            port = 80
    no_proxy = ",".join(
        value
        for value in (os.getenv("NO_PROXY", ""), os.getenv("no_proxy", ""))
        if value
    )
    if host and host_matches_no_proxy(host, port, no_proxy):
        return ""

    explicit = (
        os.getenv("LLM_PROXY_URL", "").strip()
        or os.getenv("MINICODE_LLM_PROXY_URL", "").strip()
    )
    if explicit:
        return normalize_proxy_url(explicit)

    if raw_scheme == "wss":
        proxy = (
            os.getenv("HTTPS_PROXY", "").strip()
            or os.getenv("https_proxy", "").strip()
            or os.getenv("HTTP_PROXY", "").strip()
            or os.getenv("http_proxy", "").strip()
        )
    elif scheme == "https":
        proxy = (
            os.getenv("HTTPS_PROXY", "").strip()
            or os.getenv("https_proxy", "").strip()
        )
    elif scheme == "http":
        proxy = (
            os.getenv("HTTP_PROXY", "").strip()
            or os.getenv("http_proxy", "").strip()
        )
    else:
        proxy = ""

    env_proxy = (
        proxy
        or os.getenv("ALL_PROXY", "").strip()
        or os.getenv("all_proxy", "").strip()
    )
    if env_proxy:
        return normalize_proxy_url(env_proxy)

    resolver = system_proxy_resolver or _discover_system_proxy
    return normalize_proxy_url(
        resolver(base_url, scheme=raw_scheme or scheme, host=host, port=port)
    )


def provider_httpx_proxy_kwargs(
    base_url: str,
    *,
    proxy_mode: object = "inherit",
) -> dict[str, object]:
    """Return explicit httpx kwargs with no implicit environment fallback."""

    proxy_url = provider_proxy_url_for_base_url(
        base_url,
        proxy_mode=proxy_mode,
    )
    return {
        "proxy": proxy_url or None,
        "trust_env": False,
    }


__all__ = [
    "PROVIDER_PROXY_MODES",
    "clear_system_proxy_cache",
    "host_matches_no_proxy",
    "normalize_provider_proxy_mode",
    "normalize_proxy_url",
    "provider_httpx_proxy_kwargs",
    "provider_proxy_url_for_base_url",
]
