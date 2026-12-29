from __future__ import annotations

import importlib.util
import shutil
import subprocess
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[3]


def test_hatch_continuity_metric_counts_rgb_only_changes():
    from PIL import Image

    spec = importlib.util.spec_from_file_location(
        "hatch_measure_continuity", ROOT / "bundled-skills" / "hatch-pet" / "scripts" / "measure_direction_continuity.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    cell = (module.CELL_WIDTH, module.CELL_HEIGHT)
    first = Image.new("RGBA", cell, (0, 0, 0, 0))
    first.paste(Image.new("RGBA", (64, 64), (255, 0, 0, 255)), (10, 10))
    recolored = first.copy()
    recolored.paste(Image.new("RGBA", (64, 64), (0, 0, 255, 255)), (10, 10))
    assert module.pair_metric(first, recolored)["diffPixels"] == 64 * 64
    assert module.pair_metric(first, first.copy())["diffPixels"] == 0


def test_figma_variable_discovery_example_compiles(tmp_path):
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is required to compile the shipped example")
    text = (ROOT / "backend" / "skills" / "curated" / "figma-generate-design" / "SKILL.md").read_text(encoding="utf-8")
    marker = text.index("const frame = figma.currentPage.findOne")
    block = text[marker:text.index("```", marker)]
    target = tmp_path / "snippet.js"
    target.write_text("async function __audit_wrapper() {\n" + block + "\n}\n", encoding="utf-8")
    completed = subprocess.run([node, "--check", str(target)], capture_output=True, text=True)
    assert completed.returncode == 0, completed.stderr
