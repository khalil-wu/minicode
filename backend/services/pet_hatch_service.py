"""The local Hatch Pet bundle and MiniCode-owned pet publication."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from tempfile import TemporaryDirectory
from pathlib import Path

from backend.agent.markdown_scopes import get_minicode_config_home_dir
from backend.atomic_io import atomic_write_text
from backend import config as _backend_config
from backend.config import PROJECT_ROOT, _update_settings_json, get_image_generation_settings, load_config_layer_stack
from backend.hooks.runtime import raise_if_config_change_blocked, run_config_change_hook
from backend.runtime_env import sanitized_subprocess_env


# Compatibility seam for tests that monkeypatch pet_hatch_service.SETTINGS_FILE.
# Leave unset (None) so production and config-isolated callers always resolve the
# current backend.config.SETTINGS_FILE dynamically instead of freezing at import time.
SETTINGS_FILE: Path | None = None


def _settings_file() -> Path:
    """Resolve the active user settings file dynamically."""
    if SETTINGS_FILE is not None:
        return Path(SETTINGS_FILE)
    return Path(_backend_config.SETTINGS_FILE)


def _resolve_bundled_hatch_dir() -> Path:
    for candidate in (
        PROJECT_ROOT / "bundled-skills" / "hatch-pet",
        Path(__file__).resolve().parent.parent / "bundled_skills" / "hatch-pet",
    ):
        if candidate.is_dir():
            return candidate
    return PROJECT_ROOT / "bundled-skills" / "hatch-pet"


BUNDLED_HATCH_DIR = _resolve_bundled_hatch_dir()
_HATCH_COPY_IGNORE = shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo", ".pytest_cache", "tests")
_HATCH_IGNORE_DIRS = frozenset({"__pycache__", ".pytest_cache", "tests"})
_HATCH_IGNORE_SUFFIXES = (".pyc", ".pyo")
_BUNDLED_SKILL_MARKER_FILENAME = ".minicode-bundled-skill.marker"
_BUNDLED_SKILL_MARKER_SALT = "v1"
_VALIDATE_ATLAS_TIMEOUT_SECONDS = 60


def bundled_skill_fingerprint(source_dir: Path) -> str:
    """Compute a deterministic content fingerprint for a bundled skill tree."""
    root = Path(source_dir).resolve()
    if not root.is_dir():
        raise FileNotFoundError(f"Bundled skill directory not found: {source_dir}")
    items: list[tuple[str, str | None]] = []
    for current_root, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(
            name for name in dirnames if name not in _HATCH_IGNORE_DIRS
        )
        current_path = Path(current_root)
        for dirname in dirnames:
            rel = (current_path / dirname).relative_to(root).as_posix()
            items.append((rel, None))
        for filename in sorted(filenames):
            if filename.endswith(_HATCH_IGNORE_SUFFIXES) or filename == _BUNDLED_SKILL_MARKER_FILENAME:
                continue
            file_path = current_path / filename
            if file_path.is_symlink() or not file_path.is_file():
                continue
            rel = file_path.relative_to(root).as_posix()
            file_digest = hashlib.sha256(file_path.read_bytes()).hexdigest()
            items.append((rel, file_digest))
    items.sort(key=lambda item: item[0])
    hasher = hashlib.sha256()
    hasher.update(f"{_BUNDLED_SKILL_MARKER_SALT}\0".encode("utf-8"))
    for rel, digest in items:
        hasher.update(rel.encode("utf-8"))
        hasher.update(b"\0")
        hasher.update((digest or "<dir>").encode("utf-8"))
        hasher.update(b"\n")
    return hasher.hexdigest()


def _read_bundled_marker(target: Path) -> str | None:
    marker_path = target / _BUNDLED_SKILL_MARKER_FILENAME
    if marker_path.is_symlink() or not marker_path.is_file():
        return None
    try:
        return marker_path.read_text(encoding="utf-8").strip() or None
    except OSError:
        return None


def _sync_bundled_hatch_skill(
    source_dir: Path,
    target: Path,
    *,
    force_reinstall: bool = False,
) -> bool:
    """Install or refresh a bundled skill atomically when missing, incomplete, or updated."""
    expected_fingerprint = bundled_skill_fingerprint(source_dir)
    if (
        not force_reinstall
        and target.is_dir()
        and not target.is_symlink()
        and (target / "SKILL.md").is_file()
        and _read_bundled_marker(target) == expected_fingerprint
    ):
        return False

    target.parent.mkdir(parents=True, exist_ok=True)
    stage_dir = Path(tempfile.mkdtemp(prefix=".hatch-pet-stage-", dir=str(target.parent)))
    backup_dir: Path | None = None
    try:
        staged_bundle = stage_dir / target.name
        shutil.copytree(source_dir, staged_bundle, ignore=_HATCH_COPY_IGNORE)
        (staged_bundle / _BUNDLED_SKILL_MARKER_FILENAME).write_text(
            f"{expected_fingerprint}\n",
            encoding="utf-8",
        )
        if target.is_symlink() or target.is_file():
            target.unlink()
            os.replace(staged_bundle, target)
        elif target.exists():
            backup_dir = stage_dir / f"{target.name}.prev"
            os.replace(target, backup_dir)
            try:
                os.replace(staged_bundle, target)
            except Exception:
                if backup_dir.exists() and not target.exists():
                    try:
                        os.replace(backup_dir, target)
                    except OSError:
                        pass
                raise
        else:
            os.replace(staged_bundle, target)
        return True
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)


def hatch_runtime() -> dict:
    import PIL

    return {"python": sys.executable, "pillow_version": PIL.__version__,
            "skill_directory": str(get_minicode_config_home_dir() / "skills" / ".bundled" / "hatch-pet"),
            "pet_directory": str(get_minicode_config_home_dir() / "pets")}


async def prepare_hatch_pet(
    skill_manager,
    *,
    provider: str | None = None,
    force_reinstall: bool = False,
) -> dict:
    from backend.async_cleanup import to_thread_cancel_safe

    image = get_image_generation_settings(provider, settings_data=load_config_layer_stack(cwd=None).effective_config())
    if not image["enabled"]:
        raise ValueError(image.get("reason") or "An image channel must be configured before creating a pet.")
    target = Path(hatch_runtime()["skill_directory"])
    source_dir = BUNDLED_HATCH_DIR if BUNDLED_HATCH_DIR.is_dir() else _resolve_bundled_hatch_dir()
    await to_thread_cancel_safe(
        _sync_bundled_hatch_skill,
        source_dir,
        target,
        force_reinstall=force_reinstall,
    )
    skill_path = (target / "SKILL.md").resolve()
    settings_file = _settings_file()
    hook = await run_config_change_hook(source="user_settings", file_path=str(settings_file))
    raise_if_config_change_blocked(hook, source="user_settings", file_path=str(settings_file))

    def enable(settings):
        skills = settings.setdefault("skills", {})
        entries = skills.setdefault("config", [])
        entries[:] = [entry for entry in entries if entry.get("path") != str(skill_path)]
        entries.append({"path": str(skill_path), "enabled": True})

    _update_settings_json(enable)
    snapshot = skill_manager.snapshot(None, config_stack=load_config_layer_stack(cwd=None))
    skills = snapshot.list_all()
    selected = next((skill for skill in skills if Path(skill["path"]).resolve() == skill_path), None)
    if selected is None:
        raise ValueError("Hatch Pet is unavailable in the current local Skill configuration.")
    return {"skill": {"name": selected["name"], "path": selected["path"]}, "skills": skills,
            "prompt": "Use $hatch-pet to help me create a new pet.", "runtime": hatch_runtime()}


def publish_hatched_pet(files: dict[str, bytes]) -> dict:
    request = json.loads(files["pet_request.json"])
    pet_id = request["pet_id"]
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", pet_id):
        raise ValueError("Pet id must use lowercase letters, digits and hyphens.")
    atlas_bytes = files["final/spritesheet-extended.webp"]
    atlas_sha256 = hashlib.sha256(atlas_bytes).hexdigest()
    chroma_key = request.get("chroma_key")
    source_dir = BUNDLED_HATCH_DIR if BUNDLED_HATCH_DIR.is_dir() else _resolve_bundled_hatch_dir()
    with TemporaryDirectory(prefix="minicode-pet-validate-") as temporary:
        atlas = Path(temporary) / "spritesheet.webp"
        atlas.write_bytes(atlas_bytes)
        cmd = [sys.executable, str(source_dir / "scripts" / "validate_atlas.py"), str(atlas), "--require-v2"]
        if isinstance(chroma_key, dict) and chroma_key.get("hex"):
            cmd.extend(["--chroma-key", str(chroma_key["hex"])])
        try:
            validated = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=sanitized_subprocess_env(),
                timeout=_VALIDATE_ATLAS_TIMEOUT_SECONDS,
            )
        except subprocess.TimeoutExpired as exc:
            raise ValueError(
                f"Pet atlas validation timed out after {_VALIDATE_ATLAS_TIMEOUT_SECONDS}s."
            ) from exc
    if validated.returncode:
        raise ValueError(validated.stdout or validated.stderr)
    review = json.loads(files["qa/review.json"])
    if review["errors"]:
        raise ValueError("Pet frame review still contains errors: " + "; ".join(review["errors"]))
    if isinstance(chroma_key, dict) and chroma_key.get("hex"):
        if "qa/chroma-despill-extended.json" not in files:
            raise ValueError("Pet chroma cleanup report is missing.")
        chroma = json.loads(files["qa/chroma-despill-extended.json"])
        if not chroma["ok"]:
            raise ValueError("Pet chroma cleanup has not passed.")
    semantics = json.loads(files["qa/direction-semantics.json"])
    directions = semantics["directions"]
    expected_labels = {"000", "022.5", "045", "067.5", "090", "112.5", "135", "157.5", "180", "202.5", "225", "247.5", "270", "292.5", "315", "337.5"}
    if len(directions) != 16 or {direction["label"] for direction in directions} != expected_labels \
            or any(direction["verdict"] not in {"pass", "warning"} for direction in directions):
        raise ValueError("All 16 pet look directions require a passing or reviewed-warning visual verdict.")
    blind = json.loads(files["qa/direction-blind-validation.json"])
    if "qa/direction-blind-answer-key.json" not in files:
        raise ValueError("Pet blind direction answer key (qa/direction-blind-answer-key.json) is missing.")
    answer_key = json.loads(files["qa/direction-blind-answer-key.json"])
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
        resolution = json.loads(raw_resolution)
        if resolution.get("severity") != "minor" or resolution.get("decision") != "accept":
            raise ValueError("Pet blind direction review has not passed.")
    destination = get_minicode_config_home_dir() / "pets" / pet_id
    if destination.is_symlink():
        raise ValueError(f"Refusing to publish pet into symlinked directory: {destination}")
    destination.mkdir(parents=True, exist_ok=True)
    sheet_target = destination / "spritesheet.webp"
    if sheet_target.is_symlink():
        raise ValueError(f"Refusing to overwrite symlinked spritesheet: {sheet_target}")
    tmp_fd, tmp_name = tempfile.mkstemp(prefix=".spritesheet.", suffix=".webp.tmp", dir=str(destination))
    tmp_sheet = Path(tmp_name)
    try:
        with os.fdopen(tmp_fd, "wb") as fh:
            fh.write(atlas_bytes)
        os.replace(tmp_sheet, sheet_target)
    except Exception:
        try:
            tmp_sheet.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    manifest = {"id": pet_id, "displayName": request["display_name"], "description": request["description"],
                "spriteVersionNumber": 2, "spritesheetPath": "spritesheet.webp"}
    atomic_write_text(destination / "pet.json", json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    return {"pet_id": f"custom:{pet_id}", "path": str(destination), "manifest": manifest}
