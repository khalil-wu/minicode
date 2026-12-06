"""Production client -> PAC parser/cache -> real loopback HTTP routing.

Only the OS proxy snapshot is a fixture. PAC files and destination/proxy TCP
servers are real. JavaScript evaluation supplies controlled PAC expectations;
no operating-system proxy preferences or external services are changed.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))


async def run(tmp_root):
    from backend.application_network import ApplicationNetworkPolicy, application_http_client
    from backend.llm import proxy_policy

    records = []
    servers = []

    async def start_server(label):
        async def handler(reader, writer):
            try:
                head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
                line = head.split(b"\r\n", 1)[0].decode("ascii")
                records.append({"server": label, "request_line": line})
                body = label.encode("ascii")
                writer.write(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: "
                    + str(len(body)).encode("ascii") + b"\r\n\r\n" + body)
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
    static_script = f'function FindProxyForURL(url, host) {{ return "PROXY 127.0.0.1:{a_port}"; }}'
    conditional_script = (f'function FindProxyForURL(url, host) {{ '
        f'if (url.indexOf("/via-a") >= 0) return "PROXY 127.0.0.1:{a_port}"; '
        f'if (url.indexOf("/via-b") >= 0) return "PROXY 127.0.0.1:{b_port}"; '
        'return "DIRECT"; }')
    scripts = {}
    for name, script in [("static", static_script), ("conditional", conditional_script)]:
        path = tmp_root / (name + ".pac")
        path.write_text(script)
        scripts[name] = path

    clean_env = {key: value for key, value in os.environ.items() if key.lower() not in {
        "http_proxy", "https_proxy", "all_proxy", "no_proxy", "llm_proxy_url", "minicode_llm_proxy_url",
        "minicode_disable_system_proxy"}}
    cases = [("static_control", "static", "/static"), ("matched_branch_control", "conditional", "/via-a"),
        ("other_proxy_branch", "conditional", "/via-b"), ("direct_branch", "conditional", "/direct")]
    rows = []
    try:
        with patch.dict(os.environ, clean_env, clear=True):
            proxy_policy.clear_system_proxy_cache()
            for name, script_name, route in cases:
                script_path = scripts[script_name]
                url = origin + route
                expectation_program = (script_path.read_text() + "\nprocess.stdout.write(FindProxyForURL("
                    + json.dumps(url) + ', "127.0.0.1"));')
                expected_directive = subprocess.check_output(["node", "-e", expectation_program], text=True)
                expected_label = ("PROXY_A" if str(a_port) in expected_directive else
                    "PROXY_B" if str(b_port) in expected_directive else "DIRECT")
                snapshot = {"proxies": {}, "exceptions": "", "pac_url": script_path.as_uri()}
                before = len(records)
                with patch.object(proxy_policy, "_read_os_system_proxy_snapshot", return_value=snapshot):
                    async with application_http_client(url, policy=ApplicationNetworkPolicy(), timeout=5) as client:
                        response = await client.get(url)
                        response.raise_for_status()
                assert len(records) == before + 1
                row = {"case": name, "expected_route": expected_label, "actual_tcp_server": response.text,
                    "actual_request_line": records[-1]["request_line"],
                    "matches_pac_program": response.text == expected_label}
                assert response.text == "PROXY_A", row
                assert row["matches_pac_program"] == (name in {"static_control", "matched_branch_control"}), row
                rows.append(row)
    finally:
        for server in servers:
            server.close()
        await asyncio.gather(*(server.wait_closed() for server in servers))
        proxy_policy.clear_system_proxy_cache()

    output = {"cases": rows, "scope": "Production application_http_client, proxy resolver/parser/cache and real loopback TCP; OS proxy snapshot fixture, PAC expectations executed by Node; no native CFNetwork execution, external provider, live OS proxy mutation or full LLM/UI.",
        "sha256": {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in [
            "backend/application_network.py", "backend/llm/proxy_policy.py",
            ".tmp/codex-src/codex-rs/http-client/src/outbound_proxy.rs",
            ".tmp/codex-src/codex-rs/http-client/src/outbound_proxy/macos.rs"]}}
    Path(__file__).with_suffix(".json").write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(output, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="pac-routing-", dir=Path(__file__).parent) as temporary:
        asyncio.run(run(Path(temporary)))
