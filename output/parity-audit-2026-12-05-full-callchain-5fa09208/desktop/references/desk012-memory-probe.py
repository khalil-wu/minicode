"""Run real plugin validation/discovery modules against an in-memory filesystem.

Only module loading, filesystem dependencies and stdout are replaced. No plugin
is installed, no user configuration is read, and no test directory is created.
"""
from __future__ import annotations

import contextlib
import io
import json
import posixpath
import stat
import sys
import types
from pathlib import Path, PurePosixPath
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[4]
FILES: dict[str, str] = {}
DIRS: set[str] = set()


class MemoryPath(PurePosixPath):
    def resolve(self, *args, **kwargs):
        return MemoryPath(posixpath.normpath(str(self)))

    def absolute(self):
        return self.resolve()

    def expanduser(self):
        return self

    def exists(self):
        return self.is_file() or self.is_dir()

    def is_file(self):
        return str(self.resolve()) in FILES

    def is_dir(self):
        return str(self.resolve()) in DIRS

    def is_symlink(self):
        return False

    def read_text(self, *args, **kwargs):
        return FILES[str(self.resolve())]

    def iterdir(self):
        yield from sorted(
            {MemoryPath(p) for p in set(FILES) | DIRS if MemoryPath(p).parent == self},
            key=str,
        )


def memory_lstat(path):
    value = MemoryPath(path)
    if value.is_file():
        return types.SimpleNamespace(st_mode=stat.S_IFREG | 0o644)
    if value.is_dir():
        return types.SimpleNamespace(st_mode=stat.S_IFDIR | 0o755)
    raise FileNotFoundError(str(path))


def memory_walk(path):
    value = MemoryPath(path)
    children = list(value.iterdir())
    directories = [p.name for p in children if p.is_dir()]
    yield str(value), directories, [p.name for p in children if p.is_file()]
    for name in directories:
        yield from memory_walk(value / name)


def load_module(name, relative):
    module = types.ModuleType(name)
    module.__file__ = str(ROOT / relative)
    exec(compile((ROOT / relative).read_text(), module.__file__, "exec"), module.__dict__)
    module.Path = MemoryPath
    return module


validator = load_module("desk012_validator", "skills/plugin-creator/scripts/validate_plugin.py")
layout = load_module("desk012_layout", "backend/plugins/layout.py")
resolver = load_module("desk012_resolver", "backend/plugins/source_agent_manifest.py")
memory_os = types.SimpleNamespace(lstat=memory_lstat, walk=memory_walk, path=posixpath, sep="/")
validator.os = memory_os
layout.os = memory_os

SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
cases = [
    ("valid_agent_plugin", {"$schema": SCHEMA, "name": "sample", "description": "Sample"}, {}),
    ("unsupported_schema", {"$schema": SCHEMA.replace("1.0.0", "9.0.0"), "name": "sample", "description": "Sample"}, {}),
    ("invalid_agent_name", {"$schema": SCHEMA, "name": "sample_bad", "description": "Sample"}, {}),
    ("optional_description_omitted", {"$schema": SCHEMA, "name": "sample"}, {}),
    ("unrelated_schema_with_legacy", {"$schema": "https://example.invalid/schema.json", "name": "unrelated", "description": "Other file"}, {".codex-plugin/plugin.json": json.dumps({"name": "actual-plugin", "description": "Actual plugin"})}),
    ("malformed_agent_mcp_json", {"$schema": SCHEMA, "name": "sample", "description": "Sample"}, {"mcp.json": "{not valid JSON"}),
]

results = []
with patch.dict(sys.modules, {"backend.plugins.source_agent_manifest": resolver}):
    for name, manifest, extra in cases:
        FILES.clear()
        DIRS.clear()
        FILES["/memory/plugin/plugin.json"] = json.dumps(manifest)
        FILES.update({"/memory/plugin/" + path: text for path, text in extra.items()})
        for path in FILES:
            DIRS.update(str(p) for p in MemoryPath(path).parents)
        root = MemoryPath("/memory/plugin")
        captured = io.StringIO()
        with contextlib.redirect_stdout(captured), contextlib.redirect_stderr(captured):
            exit_code = validator.main([str(root)])
        found = layout.find_plugin_manifest_path(root)
        resolve_error = None
        resolved = None
        if found is not None and found.name == "plugin.json" and found.parent == root:
            try:
                resolved = resolver.resolve_agent_manifest(manifest, root)
            except ValueError as error:
                resolve_error = str(error)
        results.append({
            "case": name,
            "validatorExit": exit_code,
            "validatorOutput": captured.getvalue().strip(),
            "runtimeManifest": str(found) if found else None,
            "runtimeResolveError": resolve_error,
            "runtimeResolvedMcp": resolved.get("mcp_servers") if resolved else None,
        })

assert results[0]["validatorExit"] == 0 and results[0]["runtimeResolveError"] is None
assert results[1]["validatorExit"] == 0 and "unsupported" in results[1]["runtimeResolveError"]
assert results[2]["validatorExit"] == 0 and "invalid" in results[2]["runtimeResolveError"]
assert results[3]["validatorExit"] == 1 and results[3]["runtimeResolveError"] is None
assert results[4]["runtimeManifest"] == "/memory/plugin/.codex-plugin/plugin.json"
assert results[5]["validatorExit"] == 0 and results[5]["runtimeResolvedMcp"] == "./mcp.json"
print(json.dumps({"scope": "real complete Python modules, in-memory filesystem; no install or UI", "results": results}, ensure_ascii=False, indent=2))
