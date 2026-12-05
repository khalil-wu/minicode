"""Wrap, check, export, or locally preview inline MiniCode visualization HTML fragments."""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

_SKILL_DIR = Path(__file__).resolve().parents[1]
_ASSETS_DIR = _SKILL_DIR / "assets"
_FRAGMENT_PLACEHOLDER = "<!--__INLINE_VISUALIZATION_FRAGMENT__-->"
_MAX_FRAGMENT_BYTES = 1_000_000
_MAX_DASHBOARD_FRAGMENT_BYTES = 2 * 1024 * 1024

_RESOURCE_SOURCES = " ".join((
    "blob:",
    "data:",
    "https://cdnjs.cloudflare.com",
    "https://cdn.jsdelivr.net",
    "https://esm.sh",
    "https://fonts.bunny.net",
    "https://fonts.googleapis.com",
    "https://fonts.gstatic.com",
    "https://unpkg.com",
))
_COMPONENT_SOURCE = "https://persistent.oaistatic.com/plugins/visualize/"
_FRAME_CSP = "; ".join((
    "default-src 'none'",
    f"script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' {_RESOURCE_SOURCES} {_COMPONENT_SOURCE}",
    f"style-src 'unsafe-inline' {_RESOURCE_SOURCES} {_COMPONENT_SOURCE}charts/",
    f"img-src {_RESOURCE_SOURCES}",
    f"font-src {_RESOURCE_SOURCES}",
    f"media-src {_RESOURCE_SOURCES}",
    "worker-src blob:",
    "connect-src blob: data:",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
))
_SHELL_CSP = _FRAME_CSP.replace("frame-src 'none'", "frame-src 'self'")


def validate_fragment(source_path: Path, *, dashboard: bool = False, original_html: Path | None = None) -> dict:
    raw = source_path.read_text(encoding="utf-8")
    byte_len = len(raw.encode("utf-8"))
    limit = _MAX_DASHBOARD_FRAGMENT_BYTES if dashboard else _MAX_FRAGMENT_BYTES
    if byte_len > limit:
        raise ValueError(f"Fragment exceeds size budget: {byte_len} > {limit} bytes")
    if re.search(r"<!doctype\b|<\s*(?:html|head|body)\b", raw, re.IGNORECASE):
        raise ValueError("source must be an HTML fragment, not a complete document")
    if dashboard:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from dashboard_check import validate_dashboard_import

        orig = original_html.read_text(encoding="utf-8") if original_html is not None else None
        validate_dashboard_import(raw, original_html=orig)

    node = os.environ.get("MINICODE_EDITOR_NODE") or shutil.which("node")
    if node:
        checker = Path(__file__).with_name("chart_check.mjs")
        cmd = [node, str(checker), str(source_path)]
        if dashboard:
            cmd.append("--dashboard")
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=20)
        if proc.returncode != 0:
            raise ValueError(proc.stdout.strip() or proc.stderr.strip() or "chart_check.mjs failed")
        return json.loads(proc.stdout)
    return {"ok": True, "bytes": byte_len, "chartCount": 0, "errors": [], "warnings": []}


def render_standalone_html(source_path: Path, *, title: str | None = None) -> str:
    fragment = source_path.read_text(encoding="utf-8")
    if re.search(r"<!doctype\b|<\s*(?:html|head|body)\b", fragment, re.IGNORECASE):
        raise ValueError("source must be an HTML fragment, not a complete document")
    css = (_ASSETS_DIR / "visualize.css").read_text(encoding="utf-8") if (_ASSETS_DIR / "visualize.css").is_file() else ""
    bridge = (
        (_ASSETS_DIR / "standalone-host-bridge.js").read_text(encoding="utf-8")
        if (_ASSETS_DIR / "standalone-host-bridge.js").is_file()
        else ""
    )
    shell_js = (
        (_ASSETS_DIR / "standalone-shell.js").read_text(encoding="utf-8")
        if (_ASSETS_DIR / "standalone-shell.js").is_file()
        else ""
    )
    doc_title = escape(title or source_path.stem.replace("-", " ").title())
    inner_doc = (
        f"<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
        f"<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
        f"<meta http-equiv=\"Content-Security-Policy\" content=\"{escape(_FRAME_CSP)}\">"
        f"<title>{doc_title}</title>"
        f"<style>{css}</style>"
        f"<script>{bridge}</script>"
        f"</head><body>{fragment}<script>{shell_js}</script></body></html>"
    )
    template_path = _ASSETS_DIR / "visualize.html"
    if template_path.is_file():
        tpl = template_path.read_text(encoding="utf-8")
        return (
            tpl.replace("__TITLE__", doc_title)
            .replace("__SHELL_CSP__", escape(_SHELL_CSP))
            .replace("__SRCDOC__", escape(inner_doc, quote=True))
        )
    return inner_doc


def serve_html(html: str, *, host: str = "127.0.0.1", port: int = 0) -> None:
    payload = html.encode("utf-8")

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, format: str, *args) -> None:  # noqa: A002
            return

    server = ThreadingHTTPServer((host, port), Handler)
    actual_host, actual_port = server.server_address
    print(f"http://{actual_host}:{actual_port}/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate, export, or preview a MiniCode visualization fragment.")
    parser.add_argument("source", type=Path, help="Absolute or relative path to the HTML fragment")
    parser.add_argument("destination", nargs="?", type=Path, help="Optional output standalone HTML path")
    parser.add_argument("--check", action="store_true", help="Run deterministic offline checks")
    parser.add_argument("--dashboard", action="store_true", help="Validate dashboard runtime import")
    parser.add_argument("--check-dashboard-edit", type=Path, default=None, help="Verify dashboard import parity against original HTML")
    parser.add_argument("--serve", action="store_true", help="Serve rendered preview on localhost")
    parser.add_argument("--port", type=int, default=0, help="Port for --serve (0 = ephemeral)")
    parser.add_argument("--title", type=str, default=None, help="Document title override")
    args = parser.parse_args(argv)

    if args.check or args.dashboard or args.check_dashboard_edit is not None:
        report = validate_fragment(
            args.source,
            dashboard=args.dashboard or args.check_dashboard_edit is not None,
            original_html=args.check_dashboard_edit,
        )
        print(json.dumps(report, indent=2))
        if not args.destination and not args.serve:
            return 0

    rendered = render_standalone_html(args.source, title=args.title)
    if args.destination:
        args.destination.parent.mkdir(parents=True, exist_ok=True)
        args.destination.write_text(rendered, encoding="utf-8")
        print(str(args.destination.resolve()))
    if args.serve:
        serve_html(rendered, port=args.port)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
