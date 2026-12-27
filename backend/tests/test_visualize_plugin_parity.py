from __future__ import annotations

import base64
import hashlib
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
UPSTREAM_PLUGIN_ROOT = Path(
    "/Applications/ChatGPT.app/Contents/Resources/plugins/openai-bundled/plugins/visualize"
)

PORTED_JS_FILES = (
    ("assets/dashboard-annotations.js", 40_000),
    ("assets/dashboard-layout.js", 10_000),
    ("assets/dashboard-source-actions.js", 7_000),
    ("assets/tweak.js", 14_000),
    ("skills/visualize/assets/calendar.js", 14_000),
    ("skills/visualize/assets/dashboard-sources.js", 14_000),
    ("skills/visualize/assets/share-shell.js", 19_000),
    ("skills/visualize/assets/standalone-host-bridge.js", 15_000),
    ("skills/visualize/assets/standalone-shell.js", 11_000),
    ("skills/visualize/scripts/acorn.mjs", 200_000),
    ("skills/visualize/scripts/check.mjs", 25_000),
    ("skills/visualize/scripts/chart_check.mjs", 3_500_000),
)

PORTED_ASSET_FILES = (
    ("assets/visualize-dark.svg", 1_700),
    ("assets/visualize.svg", 1_700),
    ("skills/visualize/assets/manifest.json", 12_000),
    ("skills/visualize/assets/share-shell.css", 7_000),
    ("skills/visualize/assets/visualize.css", 40_000),
    ("skills/visualize/assets/visualize.html", 22_000),
)

PORTED_PY_FILES = (
    ("skills/visualize/scripts/chart_structure.py", 2_000),
    ("skills/visualize/scripts/connector_mocks.py", 18_000),
    ("skills/visualize/scripts/dashboard_check.py", 18_000),
    ("skills/visualize/scripts/render.py", 40_000),
    ("skills/visualize/scripts/save.py", 15_000),
)

PORTED_NOTICE_FILES = (
    ("skills/visualize/scripts/acorn.LICENSE.txt", 1_000),
    ("skills/visualize/scripts/chart_check.NOTICES.txt", 40_000),
)

ALL_PORTED_FILES = [
    rel for rel, _ in (*PORTED_JS_FILES, *PORTED_ASSET_FILES, *PORTED_PY_FILES, *PORTED_NOTICE_FILES)
]


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _node_bin() -> str:
    node = os.environ.get("MINICODE_EDITOR_NODE") or shutil.which("node")
    if not node:
        pytest.skip("node binary is unavailable")
    return node


def test_ported_files_present_readable_and_non_stub():
    for rel, min_bytes in (*PORTED_JS_FILES, *PORTED_ASSET_FILES, *PORTED_PY_FILES, *PORTED_NOTICE_FILES):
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


def test_ported_files_match_upstream_sha256():
    if not UPSTREAM_PLUGIN_ROOT.is_dir():
        pytest.skip("upstream ChatGPT.app visualize plugin is not installed")
    for rel in ALL_PORTED_FILES:
        upstream = UPSTREAM_PLUGIN_ROOT / rel
        local = PLUGIN_ROOT / rel
        assert upstream.is_file(), f"missing upstream file: {upstream}"
        assert local.is_file(), f"missing local file: {local}"
        assert stat.S_IMODE(local.stat().st_mode) == 0o644, f"expected 0644 on {rel}"
        assert _sha256(local) == _sha256(upstream), f"SHA-256 mismatch for {rel}"


def test_node_syntax_check_ported_and_compat_js():
    node = _node_bin()
    targets = [rel for rel, _ in PORTED_JS_FILES]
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


def test_dashboard_views_and_connector_mocks_integration(tmp_path: Path):
    connector = runpy.run_path(str(PLUGIN_ROOT / "skills/visualize/scripts/connector_mocks.py"))
    dashboard_check = runpy.run_path(str(PLUGIN_ROOT / "skills/visualize/scripts/dashboard_check.py"))
    DashboardViews = dashboard_check["DashboardViews"]

    tabbed_html = (
        '<dash-tabs role="tablist">'
        '<button role="tab" aria-selected="true" data-view="overview">Overview</button>'
        '<button role="tab" aria-selected="false" data-view="details">Details</button>'
        "</dash-tabs>"
        '<dash-block id="b1" data-view="overview" sources="s1"></dash-block>'
        '<dash-block id="b2" data-view="details" sources="s2" hidden></dash-block>'
    ).encode("utf-8")
    datasets = {
        "s1": ("./s1.csv", 17_000_000),
        "s2": ("./s2.csv", 17_000_000),
        "shared": ("./shared.csv", 1_000_000),
    }
    assert DashboardViews(tabbed_html).peak(datasets) == 18_000_000

    unsplit_html = (
        '<dash-block id="b1" sources="s1"></dash-block>'
        '<dash-block id="b2" sources="s2"></dash-block>'
    ).encode("utf-8")
    assert DashboardViews(unsplit_html).peak(datasets) == 35_000_000

    # Exercise the real connector_mocks.py -> dashboard_check.py['DashboardViews'] call path (>32 MB total).
    bindings = {
        "s1": {"type": "file", "path": "./s1.csv"},
        "s2": {"type": "file", "path": "./s2.csv"},
    }
    row = b"north-america-enterprise," + (b"x" * 974) + b"\n"  # 1,000 bytes/row
    csv_bytes = b"region,pad\n" + row * 17_000  # 17,000,011 bytes each (34,000,022 total)
    (tmp_path / "s1.csv").write_bytes(csv_bytes)
    (tmp_path / "s2.csv").write_bytes(csv_bytes)

    split_frag = tmp_path / "split.html"
    split_frag.write_text(
        f"<!-- vis-bindings\n{json.dumps(bindings)}\n-->\n{tabbed_html.decode('utf-8')}\n",
        encoding="utf-8",
    )
    split_root = connector["pin_preview_root"](split_frag)
    out_text, out_script = connector["read_local_preview"](split_root, None, 1_000_000, dashboard=True)
    assert "Sampled preview" in out_script
    assert "s1.csv" in out_script and "s2.csv" in out_script
    assert "overview" in out_text

    unsplit_frag = tmp_path / "unsplit.html"
    unsplit_frag.write_text(
        f"<!-- vis-bindings\n{json.dumps(bindings)}\n-->\n{unsplit_html.decode('utf-8')}\n",
        encoding="utf-8",
    )
    unsplit_root = connector["pin_preview_root"](unsplit_frag)
    with pytest.raises(ValueError, match="Dashboard active tab is 34000022 bytes; limit 32000000"):
        connector["read_local_preview"](unsplit_root, None, 1_000_000, dashboard=True)


def test_render_and_chart_check_compatibility(tmp_path: Path):
    node = _node_bin()
    render_py = PLUGIN_ROOT / "skills/visualize/scripts/render.py"
    plot_frag = tmp_path / "plot.html"
    plot_frag.write_text(
        '<div id="plot"></div>\n'
        '<script type="module">\n'
        'import * as Plot from "https://persistent.oaistatic.com/plugins/visualize/charts/1.10.3/plot.js";\n'
        'Plot.mount(document.getElementById("plot"), { marks: [] });\n'
        "</script>\n",
        encoding="utf-8",
    )
    proc = subprocess.run(
        [sys.executable, str(render_py), str(plot_frag), "--check"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr or proc.stdout
    report = json.loads(proc.stdout)
    assert report.get("status") == "passed"
    assert report.get("chartPayloads") == "not-checked"

    dash = tmp_path / "dash.html"
    dash.write_text(
        '<script type="module">'
        'import "https://persistent.oaistatic.com/plugins/visualize/charts/v1/dashboard.js";'
        '</script><div id="dash-box"></div>\n',
        encoding="utf-8",
    )
    dash_check_proc = subprocess.run(
        [sys.executable, str(render_py), str(dash), "--check", "--dashboard"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert dash_check_proc.returncode == 0, dash_check_proc.stderr or dash_check_proc.stdout
    dash_report = json.loads(dash_check_proc.stdout)
    assert dash_report.get("status") == "passed"

    dash_html_proc = subprocess.run(
        [sys.executable, str(render_py), str(dash), "--dashboard"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert dash_html_proc.returncode == 0, dash_html_proc.stderr or dash_html_proc.stdout
    assert "<!doctype html>" in dash_html_proc.stdout.lower()

    # Upstream render.py rejects legacy data-viz-chart payloads for new charts.
    legacy = tmp_path / "legacy.html"
    legacy.write_text(
        '<div id="kpi-box"><script type="application/json" data-viz-chart>'
        '{"id":"kpi","title":"Monthly Revenue","columns":["month","rev"],'
        '"rows":[["Jan",100],["Feb",120]],"spec":{"type":"line","x":"month","y":"rev"}}'
        "</script></div>\n",
        encoding="utf-8",
    )
    legacy_proc = subprocess.run(
        [sys.executable, str(render_py), str(legacy), "--check"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert legacy_proc.returncode != 0
    assert "Use Observable Plot for new charts" in (legacy_proc.stderr + legacy_proc.stdout)

    # chart_check.mjs still parses ../charts/instructions.md cleanly and validates authored HTML.
    chart_check = PLUGIN_ROOT / "skills/visualize/scripts/chart_check.mjs"
    cc_proc = subprocess.run(
        [node, str(chart_check), str(legacy)],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert cc_proc.returncode != 0
    assert "Static chart data has no loading script" in (cc_proc.stderr + cc_proc.stdout)


def test_save_py_installed_header_and_bind_with_manifest():
    manifest = json.loads((PLUGIN_ROOT / "skills/visualize/assets/manifest.json").read_text(encoding="utf-8"))
    save_mod = runpy.run_path(str(PLUGIN_ROOT / "skills/visualize/scripts/save.py"))
    installed_header = save_mod["installed_header"]
    saved_header = save_mod["saved_header"]
    bind = save_mod["bind"]

    version = manifest["chartVersion"]

    def _sri(hex_digest: str) -> str:
        return "sha256-" + base64.b64encode(bytes.fromhex(hex_digest)).decode("ascii")

    plot_url = f"https://persistent.oaistatic.com/plugins/visualize/charts/{version}/plot.js"
    controls_url = f"https://persistent.oaistatic.com/plugins/visualize/charts/{version}/controls.js"
    dashboard_url = f"https://persistent.oaistatic.com/plugins/visualize/charts/{version}/dashboard.js"

    # Default plot-only import map
    plot_header = installed_header()
    assert plot_header.startswith('<script type="importmap">') and plot_header.endswith("</script>\n")
    plot_map = json.loads(plot_header[len('<script type="importmap">') : -len("</script>\n")])
    assert plot_map == {
        "imports": {"visualize:plot": plot_url},
        "integrity": {plot_url: _sri(manifest["release"])},
    }
    assert saved_header(plot_header) == plot_header

    # Plot + controls import map
    controls_header = installed_header(plot=True, controls=True)
    controls_map = json.loads(controls_header[len('<script type="importmap">') : -len("</script>\n")])
    assert controls_map == {
        "imports": {"visualize:plot": plot_url, "visualize:controls": controls_url},
        "integrity": {
            plot_url: _sri(manifest["release"]),
            controls_url: _sri(manifest["files"]["controls.js"]),
        },
    }

    # Plot + dashboard import map
    dash_header = installed_header(plot=True, dashboard=True)
    dash_map = json.loads(dash_header[len('<script type="importmap">') : -len("</script>\n")])
    assert dash_map == {
        "imports": {"visualize:plot": plot_url, "visualize:dashboard": dashboard_url},
        "integrity": {
            plot_url: _sri(manifest["release"]),
            dashboard_url: _sri(manifest["files"]["dashboard.js"]),
        },
    }
    assert saved_header(dash_header) == dash_header

    # Invalid flag combinations
    with pytest.raises(ValueError, match="Dashboard already registers shared controls"):
        installed_header(plot=True, dashboard=True, controls=True)
    with pytest.raises(ValueError, match="Choose Plot, Dashboard or both"):
        installed_header(plot=False, dashboard=False, controls=False)

    # Real bind() execution preserving leading vis-bindings comment for dashboards
    frag = (
        '<!-- vis-bindings\n{"sales":{"type":"json","value":{"total":1}}}\n-->\n'
        '<div id="plot"></div>\n'
        '<script type="module">\n'
        'import * as Plot from "visualize:plot";\n'
        'import "visualize:dashboard";\n'
        "void Plot;\n"
        "</script>\n"
    )
    bound, scripts = bind(frag)
    assert bound.startswith('<!-- vis-bindings\n{"sales":{"type":"json","value":{"total":1}}}\n-->\n' + dash_header)
    assert scripts is not None and len(scripts) == 1
    assert scripts[0]["type"] == "module"
