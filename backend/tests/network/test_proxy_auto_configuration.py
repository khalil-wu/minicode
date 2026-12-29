from __future__ import annotations

import asyncio
import os
from unittest.mock import patch

import pytest

from backend.application_network import (
    ApplicationNetworkController,
    ApplicationNetworkDenied,
    ApplicationNetworkPolicy,
    DestinationPolicy,
    application_http_client,
)
from backend.llm import proxy_policy


@pytest.mark.asyncio
async def test_w4lm_07_pac_executes_per_url_branches_and_direct(tmp_path):
    records: list[dict[str, str]] = []
    servers = []

    async def start_server(label: str) -> int:
        async def handler(reader, writer):
            try:
                head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
                line = head.split(b"\r\n", 1)[0].decode("ascii")
                records.append({"server": label, "request_line": line})
                body = label.encode("ascii")
                writer.write(
                    b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: "
                    + str(len(body)).encode("ascii")
                    + b"\r\n\r\n"
                    + body
                )
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        server = await asyncio.start_server(handler, "127.0.0.1", 0)
        servers.append(server)
        return server.sockets[0].getsockname()[1]

    origin_port = await start_server("DIRECT")
    a_port = await start_server("PROXY_A")
    b_port = await start_server("PROXY_B")
    origin = f"http://127.0.0.1:{origin_port}"

    static_pac = tmp_path / "static.pac"
    static_pac.write_text(f'function FindProxyForURL(url, host) {{ return "PROXY 127.0.0.1:{a_port}"; }}')
    conditional_pac = tmp_path / "conditional.pac"
    conditional_pac.write_text(
        "function FindProxyForURL(url, host) {\n"
        f'  if (shExpMatch(url, "*/via-a*")) return "PROXY 127.0.0.1:{a_port}";\n'
        f'  if (url.indexOf("/via-b") >= 0) return "PROXY 127.0.0.1:{b_port}";\n'
        '  return "DIRECT";\n'
        "}\n"
    )

    clean_env = {
        k: v
        for k, v in os.environ.items()
        if k.lower()
        not in {
            "http_proxy", "https_proxy", "all_proxy", "no_proxy",
            "llm_proxy_url", "minicode_llm_proxy_url", "minicode_disable_system_proxy",
        }
    }

    try:
        with patch.dict(os.environ, clean_env, clear=True):
            proxy_policy.clear_system_proxy_cache()
            # Per-client routing across static + all 3 conditional branches.
            cases = [
                (static_pac, "/static", "PROXY_A"),
                (conditional_pac, "/via-a", "PROXY_A"),
                (conditional_pac, "/via-b", "PROXY_B"),
                (conditional_pac, "/direct", "DIRECT"),
            ]
            for pac_file, route, expected in cases:
                url = origin + route
                snapshot = {"proxies": {}, "exceptions": "", "pac_url": pac_file.as_uri()}
                with patch.object(proxy_policy, "_read_os_system_proxy_snapshot", return_value=snapshot):
                    async with application_http_client(url, policy=ApplicationNetworkPolicy(), timeout=5) as client:
                        resp = await client.get(url)
                        resp.raise_for_status()
                        assert resp.text == expected

            # Single reused client initialized with base origin routes each path to its own PAC branch.
            snapshot = {"proxies": {}, "exceptions": "", "pac_url": conditional_pac.as_uri()}
            with patch.object(proxy_policy, "_read_os_system_proxy_snapshot", return_value=snapshot):
                async with application_http_client(origin, policy=ApplicationNetworkPolicy(), timeout=5) as shared:
                    assert (await shared.get(origin + "/via-a")).text == "PROXY_A"
                    assert (await shared.get(origin + "/via-b")).text == "PROXY_B"
                    assert (await shared.get(origin + "/direct")).text == "DIRECT"

            # Managed policy denies disallowed host BEFORE PAC evaluation.
            controller = ApplicationNetworkController()
            controller.publish(0, DestinationPolicy(frozenset({"allowed.test"})))
            with patch.object(proxy_policy, "_read_os_system_proxy_snapshot", return_value=snapshot):
                async with application_http_client("https://denied.test", policy=controller.policy, timeout=5) as managed:
                    with pytest.raises(ApplicationNetworkDenied, match="destination"):
                        await managed.get("https://denied.test/via-a")
    finally:
        for server in servers:
            server.close()
        await asyncio.gather(*(server.wait_closed() for server in servers))
        proxy_policy.clear_system_proxy_cache()


def test_w4lm_07_pac_helpers_wss_normalization_and_empty_path_fallback():
    script = (
        "function FindProxyForURL(url, host) {\n"
        '  if (url.indexOf("https://") === 0 && dnsDomainIs(host, ".corp.example")) return "PROXY 10.0.0.1:8080; DIRECT";\n'
        '  if (isPlainHostName(host) || isInNet(host, "127.0.0.0", "255.0.0.0")) return "DIRECT";\n'
        '  return "PROXY 10.0.0.2:3128";\n'
        "}\n"
    )
    assert proxy_policy.evaluate_pac_script(script, "wss://api.corp.example/v1") == "http://10.0.0.1:8080"
    assert proxy_policy.evaluate_pac_script(script, "http://127.0.0.1:8000/test") == ""
    assert proxy_policy.evaluate_pac_script(script, "http://intranet/test") == ""
    assert proxy_policy.evaluate_pac_script(script, "https://public.example.org/test") == "http://10.0.0.2:3128"

    # Even with node unavailable (empty PATH), fallback JS engine still evaluates PAC branches accurately.
    with patch.object(proxy_policy.shutil, "which", return_value=None):
        assert proxy_policy.evaluate_pac_script(script, "wss://api.corp.example/v1") == "http://10.0.0.1:8080"
        assert proxy_policy.evaluate_pac_script(script, "http://127.0.0.1:8000/test") == ""
