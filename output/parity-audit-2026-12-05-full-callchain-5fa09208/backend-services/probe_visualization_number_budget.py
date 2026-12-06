"""Compare actual Desktop state consumers with MiniCode after JSON transport.

Only audit artifacts are written. Desktop D6SK and SKgO execute from the installed
ASAR in a VM, using the repository's Zod for the same schema constructors. Their
atom/store dependencies are memory fixtures. MiniCode uses the production
VisualizationSave model and VisualizationStateStore.save with memory-only I/O.
No renderer, HTTP server, real conversation, or user state is modified.
"""
from __future__ import annotations

from contextlib import nullcontext
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

NODE = r"""
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const z = require(process.cwd() + '/frontend/node_modules/zod');
const bytes = fs.readFileSync('/Applications/ChatGPT.app/Contents/Resources/webview.asar');
const base = 8 + bytes.readUInt32LE(4);
let entry = JSON.parse(bytes.subarray(16, 16 + bytes.readUInt32LE(12)).toString());
for (const part of 'webview/assets/async/400187.2ef54b8a93.js'.split('/')) entry = entry.files[part];
const source = bytes.subarray(base + Number(entry.offset), base + Number(entry.offset) + entry.size).toString();
const storage = new Map();
const cache = {};
const modules = {
  ASxG: { Ikc: z.object, Pq9: z.json, YOg: z.array, YjP: z.string, g1P: z.record, L5J: z.unknown },
  SZCv: require('node:util').isDeepStrictEqual,
  Q840: { A4: () => ({}), i1: () => ({}), v7: () => {} },
  DBCl: { XHz: path => path }, // All fixtures have one identical absolute POSIX path.
  ZIaK: {}, Nh13: {}, OWtl: { u: {} },
  kpIY: { TB: key => storage.get(key), w5: () => {}, jx: () => {},
    EG: (key, update) => storage.set(key, Object.fromEntries(
      Object.entries(update.entries).map(([id, record]) => [id, record.value]))) },
};
function load(id) {
  if (Object.hasOwn(modules, id)) return modules[id];
  if (cache[id]) return cache[id];
  const start = source.indexOf(id + ':(function');
  const next = id === 'D6SK' ? 'U1w0' : 'M9WK';
  const end = source.indexOf('),' + next + ':', start);
  if (start < 0 || end < 0) throw Error('Reference module boundary missing: ' + id);
  const body = source.slice(start + id.length + 1, end + 1);
  const exports = {};
  cache[id] = exports;
  vm.runInNewContext(body, { TextEncoder, crypto })( {}, exports, load );
  return exports;
}
load.n = module => () => module;
load.d = (target, getters, values) => {
  for (const [name, get] of Object.entries(getters)) Object.defineProperty(target, name, { get });
  for (const [name, value] of Object.entries(values || {})) target[name] = value;
};
const desktop = load('D6SK');
const interaction = load('SKgO');
function fixture(name, kind, number, nativeSize) {
  const value = kind === 'widget' ? { modelContent: { n: number, pad: '' }, privateContent: null }
    : { n: number, pad: '' };
  const size = () => kind === 'widget' ? Buffer.byteLength(JSON.stringify(value)) : JSON.stringify(value, null, 2).length;
  const target = kind === 'widget' ? value.modelContent : value;
  target.pad = 'x'.repeat(nativeSize - size());
  if (size() !== nativeSize) throw Error('Unexpected fixture budget');
  const identity = { hostId: 'local', threadId: 'audit-thread', path: '/audit/widget.html' };
  storage.clear();
  const result = kind === 'widget' ? desktop.h0(identity, value) : desktop.xs(identity, value);
  return { name, kind, wire: JSON.stringify(value), native_size: size(), native_result: result,
    native_storage_entries: storage.size,
    frontend_context_schema_accepts: kind === 'interaction' ? interaction.PC(value) !== undefined : null };
}
process.stdout.write(JSON.stringify({
  reference_sha256: crypto.createHash('sha256').update(source).digest('hex'),
  reference_modules: ['400187.2ef54b8a93.js:D6SK', '400187.2ef54b8a93.js:SKgO'],
  cases: [fixture('widget_exponent_valid_limit', 'widget', 1e-7, 16384),
    fixture('widget_decimal_over_limit', 'widget', 1e-6, 16387),
    fixture('widget_integer_control', 'widget', 7, 16384),
    fixture('interaction_exponent_valid_limit', 'interaction', 1e-7, 32768),
    fixture('interaction_decimal_protocol_negative_control', 'interaction', 1e-6, 32771),
    fixture('interaction_integer_control', 'interaction', 7, 32768)]
}));
"""


def main() -> None:
    from backend.api.routes_visualizations import VisualizationSave
    from backend.conversations.visualization_state import VisualizationStateStore, _json_text

    reference = json.loads(subprocess.run(["node", "-e", NODE], cwd=ROOT,
        capture_output=True, text=True, check=True).stdout)
    repository = SimpleNamespace(storage_root=Path("/in-memory/audit"), _safe_id=lambda value: value)
    store = VisualizationStateStore(repository)
    for case in reference["cases"]:
        state = json.loads(case.pop("wire"))
        request = VisualizationSave.model_validate({"thread_id": "audit-thread", "host_id": "local",
            "path": "/audit/widget.html", "state": state})
        interaction = case["kind"] == "interaction"
        serialized = _json_text(state, pretty=interaction)
        case["python_size"] = len(serialized.encode("utf-16-le")) // 2 if interaction else len(serialized.encode("utf-8"))
        writes = []
        with patch("backend.conversations.visualization_state.file_mutation_locks", lambda *_: nullcontext()), \
             patch.object(store, "_read", lambda *_: {}), \
             patch("backend.conversations.visualization_state.atomic_write_text", lambda path, text: writes.append(text)):
            case["minicode_result"] = store.save(request.host_id, request.thread_id, request.path,
                request.state, interaction=interaction)
        case["minicode_storage_writes"] = len(writes)
    cases = {case["name"]: case for case in reference["cases"]}
    for name in ("widget_exponent_valid_limit", "interaction_exponent_valid_limit"):
        assert cases[name]["native_result"]["ok"] and not cases[name]["minicode_result"]["ok"]
    assert not cases["widget_decimal_over_limit"]["native_result"]["ok"]
    assert cases["widget_decimal_over_limit"]["minicode_result"]["ok"]
    for name in ("widget_integer_control", "interaction_integer_control"):
        assert cases[name]["native_result"]["ok"] and cases[name]["minicode_result"]["ok"]
    reference["scope"] = "Actual Desktop module bodies with schema/store fixtures; production MiniCode request model/save; no UI/HTTP/real storage"
    reference["source_sha256"] = {path: hashlib.sha256((ROOT / path).read_bytes()).hexdigest() for path in (
        "backend/conversations/visualization_state.py", "backend/api/routes_visualizations.py",
        "frontend/src.v2/chat/visualizations/visualization-host-handlers.ts",
        "frontend/src.v2/chat/visualizations/visualization-service.ts")}
    output = json.dumps(reference, ensure_ascii=False, indent=2) + "\n"
    Path(__file__).with_suffix(".json").write_text(output)
    print(output, end="")


if __name__ == "__main__":
    main()
