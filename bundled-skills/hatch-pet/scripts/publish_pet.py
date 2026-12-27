#!/usr/bin/env python3
"""Validate and atomically publish a hatched v2 pet into MiniCode's pets directory."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from tempfile import TemporaryDirectory

_PET_ID_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")
_EXPECTED_DIRECTION_LABELS = frozenset(
    {
        "000", "022.5", "045", "067.5",
        "090", "112.5", "135", "157.5",
        "180", "202.5", "225", "247.5",
        "270", "292.5", "315", "337.5",
    }
)
_VALIDATE_ATLAS_TIMEOUT_SECONDS = 60
_REQUIRED_FILES = (
    "pet_request.json",
    "final/spritesheet-extended.webp",
    "qa/review.json",
    "qa/direction-semantics.json",
    "qa/direction-blind-answer-key.json",
    "qa/direction-blind-validation.json",
)
_SAFE_SUBPROCESS_ENV_KEYS = frozenset(
    {"PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "SYSTEMROOT"}
)


def _default_pets_dir() -> Path:
    configured = (os.environ.get("MINICODE_CONFIG_DIR") or "").strip()
    config_home = Path(configured).expanduser() if configured else Path.home() / ".minicode"
    return config_home.resolve() / "pets"


def _minimal_validator_env() -> dict[str, str]:
    return {
        key: value
        for key, value in os.environ.items()
        if key.upper() in _SAFE_SUBPROCESS_ENV_KEYS or key.upper().startswith("PYTHON")
    }


def _atomic_write_bytes(target: Path, data: bytes, *, prefix: str, suffix: str) -> None:
    if target.is_symlink():
        raise ValueError(f"Refusing to overwrite symlinked file: {target}")
    tmp_fd, tmp_name = tempfile.mkstemp(prefix=prefix, suffix=suffix, dir=str(target.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(tmp_fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, target)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _read_run_files(run_dir: Path) -> dict[str, bytes]:
    if not run_dir.is_dir():
        raise ValueError(f"Pet run directory not found: {run_dir}")
    files: dict[str, bytes] = {}
    for rel in _REQUIRED_FILES:
        path = run_dir / rel
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Required pet run artifact is missing: {rel}")
        files[rel] = path.read_bytes()
    request = json.loads(files["pet_request.json"].decode("utf-8"))
    chroma_key = request.get("chroma_key")
    if isinstance(chroma_key, dict) and chroma_key.get("hex"):
        rel = "qa/chroma-despill-extended.json"
        path = run_dir / rel
        if path.is_symlink() or not path.is_file():
            raise ValueError("Pet chroma cleanup report is missing.")
        files[rel] = path.read_bytes()
    resolution_path = run_dir / "qa/blind-review-resolution.json"
    if resolution_path.is_file() and not resolution_path.is_symlink():
        files["qa/blind-review-resolution.json"] = resolution_path.read_bytes()
    return files


def publish_run_dir(run_dir: Path, *, pet_dir: Path | None = None) -> dict:
    """Validate a hatch-pet run directory and atomically publish pet.json + spritesheet.webp."""
    files = _read_run_files(run_dir.resolve())
    request = json.loads(files["pet_request.json"].decode("utf-8"))
    pet_id = str(request.get("pet_id") or "")
    if not _PET_ID_RE.fullmatch(pet_id):
        raise ValueError("Pet id must use lowercase letters, digits and hyphens.")
    display_name = str(request.get("display_name") or "").strip()
    description = str(request.get("description") or "")
    if not display_name:
        raise ValueError("Pet request is missing display_name.")

    atlas_bytes = files["final/spritesheet-extended.webp"]
    atlas_sha256 = hashlib.sha256(atlas_bytes).hexdigest()
    chroma_key = request.get("chroma_key")
    validator = Path(__file__).resolve().with_name("validate_atlas.py")
    if not validator.is_file():
        raise ValueError(f"Atlas validator script not found: {validator}")

    with TemporaryDirectory(prefix="minicode-pet-validate-") as temporary:
        atlas = Path(temporary) / "spritesheet.webp"
        atlas.write_bytes(atlas_bytes)
        cmd = [sys.executable, str(validator), str(atlas), "--require-v2"]
        if isinstance(chroma_key, dict) and chroma_key.get("hex"):
            cmd.extend(["--chroma-key", str(chroma_key["hex"])])
        try:
            validated = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=_minimal_validator_env(),
                timeout=_VALIDATE_ATLAS_TIMEOUT_SECONDS,
            )
        except subprocess.TimeoutExpired as exc:
            raise ValueError(
                f"Pet atlas validation timed out after {_VALIDATE_ATLAS_TIMEOUT_SECONDS}s."
            ) from exc
    if validated.returncode:
        raise ValueError(validated.stdout or validated.stderr or "Pet atlas validation failed.")

    review = json.loads(files["qa/review.json"].decode("utf-8"))
    if review.get("errors"):
        raise ValueError("Pet frame review still contains errors: " + "; ".join(review["errors"]))
    if isinstance(chroma_key, dict) and chroma_key.get("hex"):
        if "qa/chroma-despill-extended.json" not in files:
            raise ValueError("Pet chroma cleanup report is missing.")
        chroma = json.loads(files["qa/chroma-despill-extended.json"].decode("utf-8"))
        if not chroma.get("ok"):
            raise ValueError("Pet chroma cleanup has not passed.")

    semantics = json.loads(files["qa/direction-semantics.json"].decode("utf-8"))
    directions = semantics.get("directions")
    if (
        not isinstance(directions, list)
        or len(directions) != 16
        or {str(direction.get("label") or "") for direction in directions} != _EXPECTED_DIRECTION_LABELS
        or any(direction.get("verdict") not in {"pass", "warning"} for direction in directions)
    ):
        raise ValueError("All 16 pet look directions require a passing or reviewed-warning visual verdict.")

    blind = json.loads(files["qa/direction-blind-validation.json"].decode("utf-8"))
    if "qa/direction-blind-answer-key.json" not in files:
        raise ValueError("Pet blind direction answer key (qa/direction-blind-answer-key.json) is missing.")
    answer_key = json.loads(files["qa/direction-blind-answer-key.json"].decode("utf-8"))
    expected_sha = str(answer_key.get("atlas_sha256") or "").strip().lower()
    if len(expected_sha) != 64 or expected_sha != atlas_sha256:
        raise ValueError("Pet blind direction answer key does not match the final spritesheet atlas SHA-256.")
    blind_sha = str(blind.get("atlas_sha256") or "").strip().lower()
    if len(blind_sha) != 64 or blind_sha != atlas_sha256:
        raise ValueError("Pet blind direction validation does not match the final spritesheet atlas SHA-256.")
    has_hard_blind_failure = bool(blind.get("errors")) or bool(blind.get("unconfirmed")) or any(
        isinstance(pair, dict)
        and pair.get("gate", "hard") == "hard"
        and (
            (isinstance(pair.get("A"), dict) and pair["A"].get("pass") is False)
            or (isinstance(pair.get("B"), dict) and pair["B"].get("pass") is False)
        )
        for pair in (blind.get("pairs") or [])
    )
    if has_hard_blind_failure:
        raise ValueError("Pet blind direction review failed hard cardinal checks and cannot be overridden.")
    if not blind.get("ok"):
        raw_resolution = files.get("qa/blind-review-resolution.json")
        if raw_resolution is None:
            raise ValueError("Pet blind direction review has not passed.")
        resolution = json.loads(raw_resolution.decode("utf-8"))
        if resolution.get("severity") != "minor" or resolution.get("decision") != "accept":
            raise ValueError("Pet blind direction review has not passed.")

    pets_root = Path(pet_dir).expanduser().resolve() if pet_dir is not None else _default_pets_dir()
    destination = pets_root / pet_id
    if destination.is_symlink():
        raise ValueError(f"Refusing to publish pet into symlinked directory: {destination}")
    destination.mkdir(parents=True, exist_ok=True)
    sheet_target = destination / "spritesheet.webp"
    manifest_target = destination / "pet.json"
    _atomic_write_bytes(sheet_target, atlas_bytes, prefix=".spritesheet.", suffix=".webp.tmp")
    manifest = {
        "id": pet_id,
        "displayName": display_name,
        "description": description,
        "spriteVersionNumber": 2,
        "spritesheetPath": "spritesheet.webp",
    }
    _atomic_write_bytes(
        manifest_target,
        (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
        prefix=".pet.",
        suffix=".json.tmp",
    )
    return {"pet_id": f"custom:{pet_id}", "path": str(destination), "manifest": manifest}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate and publish a hatched v2 pet into MiniCode.")
    parser.add_argument("--run-dir", required=True, help="Path to the completed hatch-pet run directory.")
    parser.add_argument(
        "--pet-dir",
        default=None,
        help="Optional override for MiniCode's pets directory (defaults to $MINICODE_CONFIG_DIR/pets).",
    )
    args = parser.parse_args(argv)
    try:
        receipt = publish_run_dir(Path(args.run_dir), pet_dir=Path(args.pet_dir) if args.pet_dir else None)
    except (OSError, ValueError, KeyError, json.JSONDecodeError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1
    print(json.dumps({"ok": True, **receipt}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
