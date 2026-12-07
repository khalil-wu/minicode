"""Conservative evidence inventory for the existing scope, not a parity gate.

Reads recorded ranges and current hashes. It does not claim to read source code
for the audit, infer parity, or change another writer's coverage records.
"""
from __future__ import annotations

from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import subprocess

BATCH = Path(__file__).resolve().parent
AUDIT = BATCH.parent
REPO = AUDIT.parent.parent
DOMAINS = ("frontend", "backend-core", "backend-services", "desktop")


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def union_ranges(ranges: list[list[int]]) -> list[list[int]]:
    result: list[list[int]] = []
    for start, end in sorted(ranges):
        if result and start <= result[-1][1] + 1:
            result[-1][1] = max(result[-1][1], end)
        else:
            result.append([start, end])
    return result


def main() -> None:
    manifest = json.loads((AUDIT / "scope-manifest.json").read_text())
    scope = manifest["files"]
    assert len({item["path"] for item in scope}) == len(scope)
    inputs = [AUDIT / domain / "coverage.jsonl" for domain in DOMAINS]
    inputs += sorted(AUDIT.glob("continuation-*/*/coverage.jsonl"))
    inputs += sorted(AUDIT.glob("page-source-*/*/coverage.jsonl"))
    records = defaultdict(list)
    invalid_records = []
    source_inputs = []
    for source in inputs:
        data = source.read_bytes()
        for lineno, line in enumerate(data.splitlines(), 1):
            record = json.loads(line)
            records[record["path"]].append(record)
        source_inputs.append({"path": str(source.relative_to(REPO)), "sha256": sha(data), "records": len(data.splitlines())})
    # These manifests explicitly record reading ranges. Harness navigation-only
    # snapshots and screenshot source hashes deliberately do not count as reads.
    manifests = [(AUDIT / "page-inventory-2026-12-06/page-state-inventory.json", "source_read_scope"),
                 (BATCH / "page-chains/reading-evidence.json", "local")]
    for source, key in manifests:
        data = source.read_bytes()
        rows = json.loads(data)[key]
        for original in rows:
            record = dict(original)
            record["status"] = record.get("status", record.get("read_status"))
            records[record["path"]].append(record)
        source_inputs.append({"path": str(source.relative_to(REPO)), "sha256": sha(data), "records": len(rows), "kind": "explicit reading manifest"})
    counts = Counter()
    by_owner = defaultdict(Counter)
    detail = []
    for item in scope:
        name = item["path"]
        path = REPO / name
        history = records.get(name, [])
        if not path.is_file():
            status, current_sha, count, valid, merged = "missing_current_file", None, None, [], []
        else:
            data = path.read_bytes()
            current_sha = sha(data)
            count = len(data.splitlines())
            valid = [r for r in history if r["sha256"] == current_sha]
            ranges = []
            for record in valid:
                for interval in record.get("read_ranges", []):
                    if not (isinstance(interval, list) and len(interval) == 2 and all(type(v) is int for v in interval) and 1 <= interval[0] <= interval[1] <= count):
                        invalid_records.append({"path": name, "range": interval, "line_count": count})
                        continue
                    ranges.append(interval)
            merged = union_ranges(ranges)
            full = count > 0 and merged == [[1, count]]
            if b"\0" not in data and full:
                status = "current_full_text_ranges"
            elif ranges:
                status = "current_partial_text_ranges"
            elif any(r["status"] == "resource-reviewed" for r in valid):
                status = "current_resource_review_record"
            elif valid:
                status = "current_record_without_text_ranges"
            elif history:
                status = "only_stale_records"
            else:
                status = "no_coverage_record"
        counts[status] += 1
        by_owner[item.get("owner", "unspecified")][status] += 1
        detail.append({"path": name, "owner": item.get("owner"), "sha256": current_sha,
                       "status": status, "line_count": count, "current_range_union": merged,
                       "current_compared_label_present": any(r["status"] == "compared" for r in valid)})
    assert sum(counts.values()) == len(scope)
    result = {
        "head": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip(),
        "scope_manifest_sha256": sha((AUDIT / "scope-manifest.json").read_bytes()),
        "scope_items": len(scope), "counts": counts, "by_owner": by_owner,
        "source_inputs": source_inputs, "invalid_current_ranges": invalid_records,
        "limitations": [
            "Counts refer to original scope-manifest items, not all reference paths or all current newly added product files.",
            "Matching SHA and full range union only confirm the recorded reading coverage, not semantic parity or independent rereading.",
            "A compared label is reported as a prior claim; this script does not certify full behavior coverage.",
            "Cross-review manifests that do not use coverage.jsonl are not merged; their independent evidence remains in their reports.",
            "Different-source partial ranges combine only for identical current SHA; stale versions never count toward current full reading.",
        ],
        "files": detail,
    }
    # Keep one inventory item per line so a future reviewer can inspect scope
    # deltas without expanding every path into ten boilerplate lines.
    items = result.pop("files")
    metadata = json.dumps(result, ensure_ascii=False, indent=2)
    encoded_items = ",\n".join("    " + json.dumps(item, ensure_ascii=False) for item in items)
    (BATCH / "coverage-summary.json").write_text(metadata[:-2] + ',\n  "files": [\n' + encoded_items + '\n  ]\n}\n')
    print(json.dumps({"scope_items": len(scope), "counts": counts, "invalid_current_ranges": len(invalid_records)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
