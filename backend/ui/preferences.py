"""UI preferences storage and retrieval."""
import json
import logging
import re
from pathlib import Path
from typing import Any, Literal
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from backend.atomic_io import atomic_write_text, file_mutation_locks

logger = logging.getLogger(__name__)

# Session ids are embedded directly into filenames, so reject anything that is
# not a safe path segment to prevent traversal outside data_dir.
_SAFE_SESSION_ID = re.compile(r"^[A-Za-z0-9_.\-]{1,128}$")


FontSize = Literal["xs", "sm", "base", "md", "lg"]


class UIPreferences(BaseModel):
    """User UI preferences."""
    model_config = ConfigDict(strict=True, extra="forbid")
    sidebar_width: int = Field(default=280, gt=0, le=640)
    runtime_rail_visible: bool = True
    message_font_size: FontSize = "base"
    code_font_size: FontSize = "sm"
    compact_mode: bool = False

    def to_dict(self) -> dict:
        """Convert to dictionary."""
        return self.model_dump()

    @classmethod
    def from_dict(cls, data: dict) -> "UIPreferences":
        """Create from dictionary."""
        return cls.model_validate(data)

    @classmethod
    def salvage_from_dict(cls, data: Any) -> "UIPreferences":
        """Recover valid fields key-by-key from drifted/partially invalid payloads."""
        if not isinstance(data, dict):
            return cls()
        try:
            return cls.model_validate(data)
        except ValidationError:
            pass
        salvaged: dict[str, Any] = {}
        for field_name in cls.model_fields:
            if field_name not in data:
                continue
            try:
                candidate = cls.model_validate({field_name: data[field_name]})
            except ValidationError:
                continue
            salvaged[field_name] = getattr(candidate, field_name)
        return cls.model_validate(salvaged) if salvaged else cls()


class UIPreferencesStore:
    """Store for UI preferences."""

    def __init__(self, data_dir: Path):
        self.data_dir = data_dir
        self.data_dir.mkdir(parents=True, exist_ok=True)

    def _get_path(self, session_id: str) -> Path:
        """Get path for session preferences."""
        clean = str(session_id or "").strip()
        if not _SAFE_SESSION_ID.match(clean):
            raise ValueError("invalid session_id for ui preferences")
        return self.data_dir / f"ui_prefs_{clean}.json"

    def get(self, session_id: str) -> UIPreferences:
        """Get preferences for session."""
        path = self._get_path(session_id)
        with file_mutation_locks([path]):
            return self._read_unlocked(session_id, path)

    def save(self, session_id: str, preferences: UIPreferences) -> None:
        """Save preferences for session."""
        path = self._get_path(session_id)
        with file_mutation_locks([path]):
            self._write_unlocked(session_id, path, preferences)

    def update(self, session_id: str, updates: dict) -> UIPreferences:
        """Update preferences for session."""
        path = self._get_path(session_id)
        validated = UIPreferences.from_dict(updates).model_dump(exclude_unset=True)
        # Read-modify-write must be one critical section.  The API creates a
        # store per request, so an instance-local cache or separately locked
        # get/save pair can otherwise lose concurrent panel preference edits.
        with file_mutation_locks([path]):
            prefs = self._read_unlocked(session_id, path)
            updated = prefs.model_copy(update=validated)
            self._write_unlocked(session_id, path, updated)
            return updated

    @staticmethod
    def _backup_path(path: Path) -> Path:
        return path.with_name(f"{path.name}.bak")

    def _read_candidate(self, candidate: Path) -> tuple[bool, UIPreferences | None]:
        try:
            raw = candidate.read_text(encoding="utf-8")
        except FileNotFoundError:
            return False, None
        except OSError as exc:
            logger.warning("Failed to read UI preferences at %s: %s", candidate, exc)
            return True, None
        try:
            parsed = json.loads(raw)
        except (json.JSONDecodeError, ValueError) as exc:
            logger.warning("Corrupt UI preferences JSON at %s: %s", candidate, exc)
            return True, None
        if not isinstance(parsed, dict):
            logger.warning("UI preferences payload at %s is not a JSON object", candidate)
            return True, None
        try:
            return True, UIPreferences.from_dict(parsed)
        except ValidationError as exc:
            logger.warning("Salvaging drifted UI preferences at %s: %s", candidate, exc)
            return True, UIPreferences.salvage_from_dict(parsed)

    def _read_unlocked(self, session_id: str, path: Path) -> UIPreferences:
        existed, prefs = self._read_candidate(path)
        if prefs is not None:
            return prefs
        backup = self._backup_path(path)
        _bak_existed, bak_prefs = self._read_candidate(backup)
        if bak_prefs is not None:
            if existed:
                logger.warning("Recovered UI preferences for %s from backup %s", session_id, backup)
            return bak_prefs
        return UIPreferences()

    def _write_unlocked(
        self,
        session_id: str,
        path: Path,
        preferences: UIPreferences,
    ) -> None:
        encoded = json.dumps(preferences.to_dict(), ensure_ascii=False, indent=2) + "\n"
        atomic_write_text(path, encoded)
        try:
            atomic_write_text(self._backup_path(path), encoded)
        except OSError as exc:
            logger.debug("Failed to write UI preferences backup for %s: %s", session_id, exc)
