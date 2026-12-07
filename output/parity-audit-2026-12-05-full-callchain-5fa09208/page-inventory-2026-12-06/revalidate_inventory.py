"""Validate the historical entry inventory without relabelling old reads as current."""
from __future__ import annotations

import hashlib
import json
from collections import Counter
from pathlib import Path
import subprocess

HERE = Path(__file__).resolve().parent
ROOT = next(p for p in HERE.parents if (p / "frontend/src.v2").is_dir())
inventory = json.loads((HERE / "page-state-inventory.json").read_text())
entries = inventory["entries"]
assert len(entries) == len({e["id"] for e in entries}) == 122
assert dict(Counter(e["kind"] for e in entries)) == inventory["counts"]
assert all(e["actual_ui_status"] == "not-run" and not e["screenshots"] for e in entries)
assert sum(e["kind"] in ("settings-pane", "settings-redirect", "settings-pane-alias") for e in entries) == 28
reads = []
changed = set()
for record in inventory["source_read_scope"]:
    file = ROOT / record["path"]
    raw = file.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    same = digest == record["sha256"]
    if not same:
        changed.add(record["path"])
    reads.append({"path": record["path"], "historical_sha256": record["sha256"],
                  "current_sha256": digest, "current_line_count": len(raw.splitlines()),
                  "status": "unchanged" if same else "stale-historical-read",
                  "claim": "Hash equality is identity evidence, not new reading or UI verification."})
locators = []
for entry in entries:
    loc = entry["source_entry"]
    path = ROOT / loc["path"]
    lines = path.read_text().splitlines()
    assert 1 <= loc["line"] <= len(lines), entry["id"]
    snippet = entry.get("entry_source_snippet")
    matches = [n for n, line in enumerate(lines, 1) if snippet and snippet.strip() == line.strip()]
    locators.append({"id": entry["id"], "path": loc["path"], "historical_line": loc["line"],
                     "source_changed_since_read": loc["path"] in changed,
                     "exact_snippet_candidate_lines": matches,
                     "claim": "Mechanical locator check only; no renewed behavior or full-file read claim."})
result = {"head": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
          "branch": subprocess.check_output(["git", "branch", "--show-current"], cwd=ROOT, text=True).strip(),
          "entries": len(entries), "settings_registration_entries": 28, "actual_ui_verified_entries": 0,
          "read_records": reads, "changed_read_paths": sorted(changed), "entry_locators": locators,
          "boundary": "Original 122-entry inventory remains a historical, non-exhaustive scope index. Stale reads have not been upgraded to current verification."}
(HERE / "validation-current.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
print(json.dumps({"entries": len(entries), "settings": 28, "changed": sorted(changed),
                  "stale_entry_locators": sum(x["source_changed_since_read"] for x in locators)}, ensure_ascii=False))
