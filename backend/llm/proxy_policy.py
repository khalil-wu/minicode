"""Shared per-provider proxy resolution for diagnostics and runtime adapters."""

from __future__ import annotations

import ctypes
import fnmatch
import hashlib
import ipaddress
import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path
from typing import Callable
from urllib.parse import urlparse, urlunparse


PROVIDER_PROXY_MODES = frozenset({"inherit", "direct"})
_SYSTEM_PROXY_CACHE_TTL_SECONDS = 60.0
_PAC_DECISION_CACHE_MAX_ENTRIES = 256
_SYSTEM_PROXY_CACHE_LOCK = threading.Lock()
_SYSTEM_PROXY_CACHE: dict[str, tuple[float, dict[str, object]]] = {}
_JSC_LIB_LOCK = threading.Lock()
_JSC_LIB: ctypes.CDLL | None = None
_JSC_UNAVAILABLE = False

_PAC_STANDARD_PRELUDE_JS = r"""
var __PAC_DNS_MAP = __DNS_MAP_JSON__;
var __PAC_MY_IP = __MY_IP_JSON__;
function alert() {}
function isPlainHostName(host) {
    return String(host || "").indexOf(".") === -1;
}
function dnsDomainIs(host, domain) {
    var h = String(host || "").toLowerCase();
    var d = String(domain || "").toLowerCase();
    return h.length >= d.length && h.substring(h.length - d.length) === d;
}
function localHostOrDomainIs(host, hostdom) {
    var h = String(host || "").toLowerCase();
    var hd = String(hostdom || "").toLowerCase();
    return h === hd || hd.indexOf(h + ".") === 0;
}
function dnsDomainLevels(host) {
    var s = String(host || "");
    if (!s) return 0;
    return s.split(".").length - 1;
}
function convert_addr(ipaddr) {
    var parts = String(ipaddr || "").split(".");
    if (parts.length !== 4) return 0;
    var out = 0;
    for (var i = 0; i < 4; i++) {
        var n = parseInt(parts[i], 10);
        if (isNaN(n) || n < 0 || n > 255) return 0;
        out = ((out << 8) | n) >>> 0;
    }
    return out;
}
function dnsResolve(host) {
    var h = String(host || "").toLowerCase();
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return h;
    return Object.prototype.hasOwnProperty.call(__PAC_DNS_MAP, h) ? __PAC_DNS_MAP[h] : null;
}
function dnsResolveEx(host) {
    var ip = dnsResolve(host);
    return ip ? ip : "";
}
function isResolvable(host) {
    return dnsResolve(host) !== null;
}
function isResolvableEx(host) {
    return dnsResolveEx(host) !== "";
}
function myIpAddress() {
    return __PAC_MY_IP || "127.0.0.1";
}
function myIpAddressEx() {
    return myIpAddress();
}
function isInNet(host, pattern, mask) {
    var ip = dnsResolve(host);
    if (!ip) return false;
    var ipNum = convert_addr(ip);
    var patNum = convert_addr(pattern);
    var maskNum = convert_addr(mask);
    return ((ipNum & maskNum) >>> 0) === ((patNum & maskNum) >>> 0);
}
function isInNetEx(ipAddress, ipPrefix) {
    var parts = String(ipPrefix || "").split("/");
    if (parts.length !== 2) return false;
    var bits = parseInt(parts[1], 10);
    if (isNaN(bits) || bits < 0 || bits > 32) return false;
    var maskNum = bits === 0 ? 0 : ((0xFFFFFFFF << (32 - bits)) >>> 0);
    var ip = dnsResolve(ipAddress);
    if (!ip) return false;
    return ((convert_addr(ip) & maskNum) >>> 0) === ((convert_addr(parts[0]) & maskNum) >>> 0);
}
function shExpMatch(str, shexp) {
    var s = String(str == null ? "" : str);
    var p = String(shexp == null ? "" : shexp);
    var re = "^";
    for (var i = 0; i < p.length; i++) {
        var ch = p.charAt(i);
        if (ch === "*") re += ".*";
        else if (ch === "?") re += ".";
        else if ("\\^$+?.()|[]{}".indexOf(ch) >= 0) re += "\\" + ch;
        else re += ch;
    }
    re += "$";
    try { return new RegExp(re).test(s); } catch (e) { return false; }
}
var __PAC_DAYS = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
var __PAC_MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
function weekdayRange(wd1, wd2, gmt) {
    var now = new Date();
    var useGmt = (wd2 === "GMT" || gmt === "GMT");
    var today = useGmt ? now.getUTCDay() : now.getDay();
    var d1 = __PAC_DAYS[String(wd1 || "").toUpperCase()];
    if (d1 === undefined) return false;
    if (wd2 === undefined || wd2 === "GMT") return today === d1;
    var d2 = __PAC_DAYS[String(wd2 || "").toUpperCase()];
    if (d2 === undefined) return false;
    return d1 <= d2 ? (today >= d1 && today <= d2) : (today >= d1 || today <= d2);
}
function dateRange() {
    var args = Array.prototype.slice.call(arguments);
    var useGmt = args.length > 0 && args[args.length - 1] === "GMT";
    if (useGmt) args.pop();
    if (args.length === 0) return false;
    var now = new Date();
    var y = useGmt ? now.getUTCFullYear() : now.getFullYear();
    var m = useGmt ? now.getUTCMonth() : now.getMonth();
    var d = useGmt ? now.getUTCDate() : now.getDate();
    function isMonth(v) { return typeof v === "string" && __PAC_MONTHS[v.toUpperCase()] !== undefined; }
    if (args.length === 1) {
        var v = args[0];
        if (isMonth(v)) return m === __PAC_MONTHS[v.toUpperCase()];
        return v > 31 ? y === v : d === v;
    }
    if (args.length === 2) {
        var a = args[0], b = args[1];
        if (isMonth(a) && isMonth(b)) {
            var m1 = __PAC_MONTHS[a.toUpperCase()], m2 = __PAC_MONTHS[b.toUpperCase()];
            return m1 <= m2 ? (m >= m1 && m <= m2) : (m >= m1 || m <= m2);
        }
        if (typeof a === "number" && typeof b === "number") {
            if (a > 31 && b > 31) return y >= a && y <= b;
            return a <= b ? (d >= a && d <= b) : (d >= a || d <= b);
        }
    }
    var mid = Math.floor(args.length / 2);
    function toDate(slice, isEnd) {
        var yy = y, mm = m, dd = d;
        for (var i = 0; i < slice.length; i++) {
            var item = slice[i];
            if (isMonth(item)) mm = __PAC_MONTHS[item.toUpperCase()];
            else if (typeof item === "number") { if (item > 31) yy = item; else dd = item; }
        }
        return Date.UTC(yy, mm, dd, isEnd ? 23 : 0, isEnd ? 59 : 0, isEnd ? 59 : 0);
    }
    var cur = Date.UTC(y, m, d, 12, 0, 0);
    return cur >= toDate(args.slice(0, mid), false) && cur <= toDate(args.slice(mid), true);
}
function timeRange() {
    var args = Array.prototype.slice.call(arguments);
    var useGmt = args.length > 0 && args[args.length - 1] === "GMT";
    if (useGmt) args.pop();
    var now = new Date();
    var h = useGmt ? now.getUTCHours() : now.getHours();
    var mi = useGmt ? now.getUTCMinutes() : now.getMinutes();
    var s = useGmt ? now.getUTCSeconds() : now.getSeconds();
    if (args.length === 1) return h === args[0];
    if (args.length === 2) return args[0] <= args[1] ? (h >= args[0] && h <= args[1]) : (h >= args[0] || h <= args[1]);
    if (args.length === 4) {
        var curM = h * 60 + mi, sM = args[0] * 60 + args[1], eM = args[2] * 60 + args[3];
        return sM <= eM ? (curM >= sM && curM <= eM) : (curM >= sM || curM <= eM);
    }
    if (args.length === 6) {
        var curS = h * 3600 + mi * 60 + s, sS = args[0] * 3600 + args[1] * 60 + args[2], eS = args[3] * 3600 + args[4] * 60 + args[5];
        return sS <= eS ? (curS >= sS && curS <= eS) : (curS >= sS || curS <= eS);
    }
    return false;
}
"""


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


def _pac_target_url(target_url: str) -> tuple[str, str]:
    """Normalize a target URL (ws/wss -> http/https) and extract its PAC host argument."""
    raw = str(target_url or "").strip()
    if not raw:
        return "", ""
    parsed = urlparse(raw)
    scheme = parsed.scheme.lower()
    if scheme == "ws":
        parsed = parsed._replace(scheme="http")
    elif scheme == "wss":
        parsed = parsed._replace(scheme="https")
    normalized_url = urlunparse(parsed)
    host = str(parsed.hostname or "").strip().lower()
    return normalized_url, host


def _load_pac_script(pac_url: str) -> tuple[str, str]:
    """Fetch a PAC script with 60s caching (and mtime/size validation for file:// URLs)."""
    cleaned = str(pac_url or "").strip()
    if not cleaned:
        return "", ""
    now = time.monotonic()
    parsed = urlparse(cleaned)
    file_sig: tuple[int, int] | None = None
    file_path: Path | None = None
    if parsed.scheme == "file":
        raw_path = urllib.request.url2pathname(parsed.path)
        if parsed.netloc and parsed.netloc.lower() != "localhost":
            raw_path = f"//{parsed.netloc}{raw_path}"
        if raw_path:
            file_path = Path(raw_path)
            try:
                stat = file_path.stat()
                file_sig = (stat.st_mtime_ns, stat.st_size)
            except OSError:
                return "", ""

    cache_key = f"pac-script:{cleaned}"
    with _SYSTEM_PROXY_CACHE_LOCK:
        cached = _SYSTEM_PROXY_CACHE.get(cache_key)
        if cached is not None and (now - cached[0]) < _SYSTEM_PROXY_CACHE_TTL_SECONDS:
            if file_sig is None or cached[1].get("file_sig") == file_sig:
                return str(cached[1].get("body") or ""), str(cached[1].get("sha256") or "")

    body = ""
    try:
        if parsed.scheme in {"http", "https"}:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(cleaned, timeout=1.5) as resp:
                body = resp.read(262144).decode("utf-8", errors="ignore")
        elif file_path is not None:
            body = file_path.read_text(encoding="utf-8", errors="ignore")[:262144]
    except Exception:
        body = ""

    digest = hashlib.sha256(body.encode("utf-8")).hexdigest() if body else ""
    with _SYSTEM_PROXY_CACHE_LOCK:
        _SYSTEM_PROXY_CACHE[cache_key] = (
            now,
            {"body": body, "sha256": digest, "file_sig": file_sig},
        )
    return body, digest


def _pac_runtime_context_bindings(script_body: str, host: str) -> tuple[dict[str, str], str]:
    """Pre-resolve target host / local IP only when the PAC script references DNS helpers."""
    dns_map: dict[str, str] = {}
    my_ip = "127.0.0.1"
    if host and any(token in script_body for token in ("dnsResolve", "isResolvable", "isInNet")):
        normalized_host = host.strip().lower()
        ip_obj = _parse_ip(normalized_host)
        if ip_obj is not None and ip_obj.version == 4:
            dns_map[normalized_host] = str(ip_obj)
        else:
            try:
                dns_map[normalized_host] = socket.gethostbyname(normalized_host)
            except OSError:
                pass
    if "myIpAddress" in script_body:
        try:
            candidate = socket.gethostbyname(socket.gethostname())
            if candidate:
                my_ip = candidate
        except OSError:
            my_ip = "127.0.0.1"
    return dns_map, my_ip


def _build_pac_program(script_body: str, target_url: str, host: str) -> str:
    dns_map, my_ip = _pac_runtime_context_bindings(script_body, host)
    prelude = _PAC_STANDARD_PRELUDE_JS.replace(
        "__DNS_MAP_JSON__", json.dumps(dns_map)
    ).replace(
        "__MY_IP_JSON__", json.dumps(my_ip)
    )
    return (
        prelude
        + "\n"
        + script_body
        + "\n;(function(){\n"
        + "  if (typeof FindProxyForURL !== 'function') return '';\n"
        + f"  var __r = FindProxyForURL({json.dumps(target_url)}, {json.dumps(host)});\n"
        + "  return __r == null ? '' : String(__r);\n"
        + "})();\n"
    )


def _eval_pac_with_node(program: str) -> str | None:
    node_bin = shutil.which("node")
    if not node_bin:
        return None
    runner = (
        "const vm = require('vm');"
        "const fs = require('fs');"
        "const code = fs.readFileSync(0, 'utf8');"
        "const out = vm.runInNewContext(code, Object.create(null), { timeout: 1000 });"
        "process.stdout.write(out == null ? '' : String(out));"
    )
    try:
        completed = subprocess.run(
            [node_bin, "-e", runner],
            input=program,
            capture_output=True,
            text=True,
            timeout=2.5,
            check=False,
        )
    except Exception:
        return None
    if completed.returncode != 0:
        return None
    return completed.stdout.strip()


def _get_macos_jsc() -> ctypes.CDLL | None:
    global _JSC_LIB, _JSC_UNAVAILABLE
    if sys.platform != "darwin" or _JSC_UNAVAILABLE:
        return None
    with _JSC_LIB_LOCK:
        if _JSC_LIB is not None:
            return _JSC_LIB
        if _JSC_UNAVAILABLE:
            return None
        try:
            lib = ctypes.CDLL("/System/Library/Frameworks/JavaScriptCore.framework/JavaScriptCore")
            lib.JSGlobalContextCreate.argtypes = [ctypes.c_void_p]
            lib.JSGlobalContextCreate.restype = ctypes.c_void_p
            lib.JSGlobalContextRelease.argtypes = [ctypes.c_void_p]
            lib.JSStringCreateWithUTF8CString.argtypes = [ctypes.c_char_p]
            lib.JSStringCreateWithUTF8CString.restype = ctypes.c_void_p
            lib.JSStringRelease.argtypes = [ctypes.c_void_p]
            lib.JSStringGetMaximumUTF8CStringSize.argtypes = [ctypes.c_void_p]
            lib.JSStringGetMaximumUTF8CStringSize.restype = ctypes.c_size_t
            lib.JSStringGetUTF8CString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t]
            lib.JSStringGetUTF8CString.restype = ctypes.c_size_t
            lib.JSEvaluateScript.argtypes = [
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_int,
                ctypes.POINTER(ctypes.c_void_p),
            ]
            lib.JSEvaluateScript.restype = ctypes.c_void_p
            lib.JSValueToStringCopy.argtypes = [
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_void_p),
            ]
            lib.JSValueToStringCopy.restype = ctypes.c_void_p
            _JSC_LIB = lib
            return lib
        except OSError:
            _JSC_UNAVAILABLE = True
            return None


def _eval_pac_with_macos_jsc(program: str) -> str | None:
    lib = _get_macos_jsc()
    if lib is None:
        return None
    ctx = lib.JSGlobalContextCreate(None)
    if not ctx:
        return None
    try:
        js_src = lib.JSStringCreateWithUTF8CString(program.encode("utf-8"))
        if not js_src:
            return None
        exc = ctypes.c_void_p(None)
        try:
            val = lib.JSEvaluateScript(ctx, js_src, None, None, 1, ctypes.byref(exc))
        finally:
            lib.JSStringRelease(js_src)
        if exc.value or not val:
            return None
        out_str = lib.JSValueToStringCopy(ctx, val, ctypes.byref(exc))
        if exc.value or not out_str:
            return None
        try:
            buf_sz = lib.JSStringGetMaximumUTF8CStringSize(out_str)
            if buf_sz <= 0:
                return ""
            buf = ctypes.create_string_buffer(buf_sz)
            lib.JSStringGetUTF8CString(out_str, buf, buf_sz)
            return buf.value.decode("utf-8", errors="ignore").strip()
        finally:
            lib.JSStringRelease(out_str)
    except Exception:
        return None
    finally:
        lib.JSGlobalContextRelease(ctx)


def _eval_pac_with_mini_racer(program: str) -> str | None:
    try:
        from py_mini_racer import MiniRacer, init_mini_racer

        init_mini_racer(ignore_duplicate_init=True)
        ctx = MiniRacer()
        try:
            result = ctx.eval(program, timeout_sec=1.5)
        finally:
            ctx.close()
        return "" if result is None else str(result).strip()
    except Exception:
        return None


def evaluate_pac_script(script_body: str, target_url: str, host: str = "") -> str:
    """Execute PAC ``FindProxyForURL(url, host)`` in an isolated JS sandbox and return the chosen proxy URL or ''."""
    if not script_body or not script_body.strip():
        return ""
    normalized_url, derived_host = _pac_target_url(target_url)
    effective_host = str(host or derived_host).strip().lower()
    program = _build_pac_program(script_body, normalized_url, effective_host)

    # Prefer isolated Node vm (hard timeout + separate process across macOS/Linux/Windows);
    # fall back to native macOS JavaScriptCore (works even with empty PATH) or lazy MiniRacer.
    raw_directive = _eval_pac_with_node(program)
    if raw_directive is None:
        raw_directive = _eval_pac_with_macos_jsc(program)
    if raw_directive is None:
        raw_directive = _eval_pac_with_mini_racer(program)
    if raw_directive is None:
        return ""
    return _parse_pac_proxy_result(raw_directive)


def _resolve_pac_proxy_url(pac_url: str, target_url: str = "", host: str = "") -> str:
    """Resolve a PAC URL for a specific target URL by executing ``FindProxyForURL(url, host)``."""
    cleaned = str(pac_url or "").strip()
    if not cleaned:
        return ""
    body, script_sha = _load_pac_script(cleaned)
    if not body:
        return ""
    normalized_url, derived_host = _pac_target_url(target_url)
    effective_host = str(host or derived_host).strip().lower()
    decision_digest = hashlib.sha256(
        f"system-proxy-pac-v1\0{cleaned}\0{script_sha}\0{normalized_url}\0{effective_host}".encode("utf-8")
    ).hexdigest()
    cache_key = f"pac-decision:{decision_digest}"
    now = time.monotonic()
    with _SYSTEM_PROXY_CACHE_LOCK:
        cached = _SYSTEM_PROXY_CACHE.get(cache_key)
        if cached is not None and (now - cached[0]) < _SYSTEM_PROXY_CACHE_TTL_SECONDS:
            return str(cached[1].get("url") or "")

    resolved = evaluate_pac_script(body, normalized_url, effective_host)

    with _SYSTEM_PROXY_CACHE_LOCK:
        pac_keys = [k for k in _SYSTEM_PROXY_CACHE if k.startswith("pac-decision:")]
        for k in pac_keys:
            if (now - _SYSTEM_PROXY_CACHE[k][0]) >= _SYSTEM_PROXY_CACHE_TTL_SECONDS:
                _SYSTEM_PROXY_CACHE.pop(k, None)
        remaining_pac_keys = [k for k in _SYSTEM_PROXY_CACHE if k.startswith("pac-decision:")]
        if len(remaining_pac_keys) >= _PAC_DECISION_CACHE_MAX_ENTRIES and cache_key not in _SYSTEM_PROXY_CACHE:
            oldest_key = min(remaining_pac_keys, key=lambda k: _SYSTEM_PROXY_CACHE[k][0])
            _SYSTEM_PROXY_CACHE.pop(oldest_key, None)
        _SYSTEM_PROXY_CACHE[cache_key] = (now, {"url": resolved})
    return resolved


def has_active_pac_proxy(*, proxy_mode: object = "inherit") -> bool:
    """Return True when system PAC script routing may vary per request URL."""
    if normalize_provider_proxy_mode(proxy_mode) == "direct":
        return False
    if _system_proxy_disabled_by_env():
        return False
    if (
        os.getenv("LLM_PROXY_URL", "").strip()
        or os.getenv("MINICODE_LLM_PROXY_URL", "").strip()
    ):
        return False
    snapshot = _read_os_system_proxy_snapshot()
    return bool(str(snapshot.get("pac_url") or "").strip())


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
        return _resolve_pac_proxy_url(pac_url, base_url, host)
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
    "evaluate_pac_script",
    "has_active_pac_proxy",
    "host_matches_no_proxy",
    "normalize_provider_proxy_mode",
    "normalize_proxy_url",
    "provider_httpx_proxy_kwargs",
    "provider_proxy_url_for_base_url",
]
