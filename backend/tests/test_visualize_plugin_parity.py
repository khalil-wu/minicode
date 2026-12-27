from __future__ import annotations

import base64
import json
import os
import py_compile
import runpy
import shutil
import stat
import subprocess
import sys
from pathlib import Path

import pytest

PLUGIN_ROOT = Path(__file__).resolve().parents[1] / "plugins" / "bundled" / "visualize"

PORTED_JS_FILES = (
    ("assets/dashboard-annotations.js", 40_000),
    ("assets/dashboard-layout.js", 10_000),
    ("assets/dashboard-source-actions.js", 7_000),
    ("skills/visualize/assets/dashboard-sources.js", 14_000),
)

PORTED_PY_FILES = (
    ("skills/visualize/scripts/chart_structure.py", 2_000),
    ("skills/visualize/scripts/connector_mocks.py", 18_000),
)

COMPAT_JS_FILES = (
    "assets/tweak.js",
    "skills/visualize/scripts/chart_check.mjs",
)

ALL_PORTED_FILES = [rel for rel, _ in PORTED_JS_FILES] + [rel for rel, _ in PORTED_PY_FILES]


def _node_bin() -> str:
    node = os.environ.get("MINICODE_EDITOR_NODE") or shutil.which("node")
    if not node:
        pytest.skip("node binary is unavailable")
    return node


def test_ported_files_present_readable_and_non_stub():
    for rel, min_bytes in (*PORTED_JS_FILES, *PORTED_PY_FILES):
        path = PLUGIN_ROOT / rel
        assert path.is_file(), f"missing ported file: {rel}"
        info = path.stat()
        assert stat.S_IMODE(info.st_mode) == 0o644, f"expected 0644 on {rel}, got {oct(stat.S_IMODE(info.st_mode))}"
        assert info.st_size >= min_bytes, f"{rel} appears truncated/stubbed: {info.st_size} < {min_bytes}"

    notice = PLUGIN_ROOT / "NOTICE"
    assert notice.is_file()
    assert stat.S_IMODE(notice.stat().st_mode) == 0o644
    notice_text = notice.read_text(encoding="utf-8")
    for rel in ALL_PORTED_FILES:
        assert rel in notice_text, f"NOTICE missing attribution entry for {rel}"


def test_node_syntax_check_ported_and_compat_js():
    node = _node_bin()
    targets = [rel for rel, _ in PORTED_JS_FILES] + list(COMPAT_JS_FILES)
    for rel in targets:
        path = PLUGIN_ROOT / rel
        assert path.is_file(), f"missing JS file: {rel}"
        assert stat.S_IMODE(path.stat().st_mode) == 0o644, f"expected 0644 on {rel}"
        proc = subprocess.run([node, "--check", str(path)], capture_output=True, text=True, timeout=20)
        assert proc.returncode == 0, f"node --check failed for {rel}: {proc.stderr or proc.stdout}"


def test_py_compile_ported_py(tmp_path: Path):
    for rel, _ in PORTED_PY_FILES:
        path = PLUGIN_ROOT / rel
        cfile = tmp_path / (path.stem + ".pyc")
        compiled = py_compile.compile(str(path), cfile=str(cfile), doraise=True)
        assert Path(compiled).is_file()


def test_chart_structure_cli_parses_composition_and_inert_scripts():
    script = PLUGIN_ROOT / "skills/visualize/scripts/chart_structure.py"
    html = (
        '<div id="wrap" data-viz-composition>'
        '<img src="x.png"><br>'
        '<noscript><span>ignored</span></noscript>'
        '<script type="application/json" data-viz-chart>{"id":"sales","type":"line"}</script>'
        '<script type="application/json" data-viz-options>{"locale":"en-US"}</script>'
        '<template><script type="application/json" data-viz-chart>{"id":"inert"}</script></template>'
        "</div>"
    )
    proc = subprocess.run(
        [sys.executable, str(script)],
        input=html,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert proc.returncode == 0, proc.stderr
    payload = json.loads(proc.stdout)
    assert set(payload.keys()) == {"roots", "ids", "scripts"}
    assert payload["ids"] == ["wrap"]
    assert len(payload["roots"]) == 1
    root = payload["roots"][0]
    assert root["id"] == "wrap"
    assert len(root["configs"]) == 2
    assert len(root["options"]) == 1
    assert [s["inert"] for s in payload["scripts"]] == [False, False, True]
    assert json.loads(payload["scripts"][0]["source"]) == {"id": "sales", "type": "line"}


def test_connector_mocks_bindings_validation_and_local_preview(tmp_path: Path):
    mod = runpy.run_path(str(PLUGIN_ROOT / "skills/visualize/scripts/connector_mocks.py"))
    declared = mod["_declared_bindings"]
    preview_binding_data = mod["preview_binding_data"]
    pin_preview_root = mod["pin_preview_root"]
    read_local_preview = mod["read_local_preview"]

    bindings = {
        "metrics": {
            "type": "tool",
            "tool": "mcp__demo__get_metrics",
            "arguments": {"query": "SELECT 1"},
            "refreshIntervalSeconds": 120,
        },
        "snapshot": {"type": "file", "path": "./data.csv"},
        "inline": {"type": "json", "value": {"label": "safe"}},
        "asset": {"type": "image", "url": "https://example.com/chart.png"},
        "lib": {"type": "library", "libraryFileId": "libfile_abc123", "refreshIntervalSeconds": 60},
    }
    fragment = f"<!-- vis-bindings\n{json.dumps(bindings)}\n-->\n<div id=\"root\"></div>\n"
    parsed = declared(fragment)
    assert set(parsed.keys()) == set(bindings.keys())

    # Raw angle brackets in vis-bindings headers must be rejected.
    with pytest.raises(ValueError, match="invalid vis-bindings header"):
        declared('<!-- vis-bindings\n{"a":{"type":"json","value":"<script>"}}\n-->\n<div></div>')

    fixture = tmp_path / "mocks.json"
    fixture.write_text(
        json.dumps(
            {
                "metrics": {
                    "tool": "mcp__demo__get_metrics",
                    "value": {"results": [{"month": "Jan", "value": 42, "tag": "<safe>"}]},
                }
            }
        ),
        encoding="utf-8",
    )
    script_html = preview_binding_data(fragment, fixture)
    assert 'id="codex-visualization-bindings"' in script_html
    assert 'id="codex-connector-mocks"' in script_html
    assert r"\u003csafe>" in script_html

    # Duplicate keys, NaN, and missing/unknown mocks must fail validation.
    with pytest.raises(ValueError, match="duplicate JSON key"):
        declared('<!-- vis-bindings\n{"a":{"type":"json","value":1},"a":{"type":"json","value":2}}\n-->\n<div></div>')
    with pytest.raises(ValueError, match="invalid vis-bindings"):
        declared('<!-- vis-bindings\n{"a":{"type":"json","value":NaN}}\n-->\n<div></div>')

    bad_fixture = tmp_path / "bad_mocks.json"
    bad_fixture.write_text(json.dumps({}), encoding="utf-8")
    with pytest.raises(ValueError, match="missing connector mocks"):
        preview_binding_data(fragment, bad_fixture)

    link_fixture = tmp_path / "link_mocks.json"
    link_fixture.symlink_to(fixture)
    with pytest.raises(ValueError, match="regular UTF-8 JSON file"):
        preview_binding_data(fragment, link_fixture)

    # Local preview reads CSV safely inside pinned root and base64-encodes it.
    frag_path = tmp_path / "view.html"
    csv_path = tmp_path / "data.csv"
    frag_path.write_text(fragment, encoding="utf-8")
    csv_path.write_text("month,value\nJan,42\nFeb,55\n", encoding="utf-8")
    root = pin_preview_root(frag_path)
    out_text, out_script = read_local_preview(root, fixture, 1_000_000)
    assert out_text == fragment
    assert 'id="codex-preview-files"' in out_script
    encoded = base64.b64encode(b"month,value\nJan,42\nFeb,55\n").decode("ascii")
    assert encoded in out_script
    assert '"mimeType":"text/csv"' in out_script

    # Dashboard mode allows >8 bindings and tool bindings without refreshIntervalSeconds.
    many = {
        f"b{i}": {"type": "tool", "tool": "mcp__demo__q", "arguments": {"i": i}}
        for i in range(10)
    }
    dash_frag = f"<!-- vis-bindings\n{json.dumps(many)}\n-->\n<div></div>\n"
    assert len(declared(dash_frag, dashboard=True)) == 10
    with pytest.raises(ValueError, match="at most 8 named bindings"):
        declared(dash_frag, dashboard=False)


def test_manifest_and_agent_metadata_preserved():
    manifest_path = PLUGIN_ROOT / ".minicode-plugin/plugin.json"
    assert manifest_path.is_file()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert manifest["name"] == "visualize"
    assert (PLUGIN_ROOT / manifest["skills"]).is_dir()
    iface = manifest["interface"]
    for icon_key in ("composerIcon", "logo", "logoDark"):
        icon_path = PLUGIN_ROOT / iface[icon_key]
        assert icon_path.is_file(), f"missing manifest icon {icon_key}: {icon_path}"
        assert stat.S_IMODE(icon_path.stat().st_mode) == 0o644

    agent_yaml = PLUGIN_ROOT / "skills/visualize/agents/minicode.yaml"
    assert agent_yaml.is_file()
    agent_text = agent_yaml.read_text(encoding="utf-8")
    for field in ("display_name:", "short_description:", "default_prompt:"):
        assert field in agent_text


def test_render_and_chart_check_compatibility(tmp_path: Path):
    _node_bin()
    render_py = PLUGIN_ROOT / "skills/visualize/scripts/render.py"
    frag = tmp_path / "sample.html"
    frag.write_text(
        '<div id="kpi-box"><script type="application/json" data-viz-chart>'
        '{"id":"kpi","title":"Monthly Revenue","columns":["month","rev"],'
        '"rows":[["Jan",100],["Feb",120]],"spec":{"type":"line","x":"month","y":"rev"}}'
        "</script></div>\n",
        encoding="utf-8",
    )
    proc = subprocess.run(
        [sys.executable, str(render_py), str(frag), "--check"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr or proc.stdout
    report = json.loads(proc.stdout)
    assert report.get("ok") is True

    dash = tmp_path / "dash.html"
    dash.write_text(
        '<script type="module">'
        'import "https://persistent.oaistatic.com/plugins/visualize/charts/v1/dashboard.js";'
        '</script><div id="dash-box"></div>\n',
        encoding="utf-8",
    )
    dash_proc = subprocess.run(
        [sys.executable, str(render_py), str(dash), "--dashboard"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert dash_proc.returncode == 0, dash_proc.stderr or dash_proc.stdout
    dash_report = json.loads(dash_proc.stdout)
    assert dash_report.get("ok") is True
