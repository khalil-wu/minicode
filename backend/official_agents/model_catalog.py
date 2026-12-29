"""A bounded, public ACP model list for the picker. Never an authentication grant."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import stat
import time

from backend.atomic_io import atomic_write_text
from backend.secret_redaction import redact_diagnostic_text, redact_secrets


# A picker may show yesterday's models after a restart. A turn must still
# negotiate with the live runtime before any conversation is sent.
_MAX_AGE = 24 * 60 * 60
_MAX_SIZE = 1024 * 1024


def _identity(path: Path) -> list:
    info = path.stat()
    return [str(path.resolve()), info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def _owner(row: dict, command: str, index: Path) -> str:
    # Never hash credentials. A committed edit replaces the index atomically,
    # including when the set of credential names did not change.
    owner = [row["id"], row["provider"], row.get("arguments"), row.get("registry_install"),
             _identity(Path(command)), _identity(index)]
    return hashlib.sha256(json.dumps(owner).encode()).hexdigest()


def _public_models(values: list, secrets: tuple[str, ...] = (), *, live: bool = False) -> list[dict]:
    """Keep credential-shaped IDs out of both the picker and subsequent RPCs."""
    def permitted(value: str, limit: int, *, multiline: bool = False) -> bool:
        return (isinstance(value, str) and 0 < len(value) <= limit
                and not any(ord(c) < 32 and not (multiline and c in "\t\r\n") for c in value)
                and not any(secret and secret in value for secret in secrets)
                and redact_diagnostic_text(value) == value and redact_secrets(value) == value)

    if not isinstance(values, list) or len(values) > 2000:
        return []
    public = []
    for entry in values:
        if not isinstance(entry, dict) or not permitted(entry.get("id"), 2048):
            continue
        name = entry.get("name")
        efforts = entry.get("reasoning_efforts", [])
        description = entry.get("description")
        sanitized_efforts = [e for e in efforts[:100] if permitted(e, 100)] if isinstance(efforts, list) else []
        default_effort = entry.get("default_reasoning_effort")
        has_default_effort = (
            isinstance(default_effort, str)
            and permitted(default_effort, 100)
            and default_effort in sanitized_efforts
        )
        public.append({
            "id": entry["id"],
            "name": name if permitted(name, 500) else entry["id"],
            **({"description": description if permitted(description, 4096, multiline=True) else ""} if live else {}),
            "reasoning_efforts": sanitized_efforts,
            **({"default_reasoning_effort": default_effort} if has_default_effort else {}),
        })
    return public


class AcpModelCatalog:
    """Use only paths derived from a validated connection's credential index."""

    def __init__(self, index: Path):
        self.index = index
        self.path = index.parent.parent / "catalogs" / index.name

    def owner(self, row: dict, command: str | None) -> str | None:
        if not command:
            return None
        try:
            return _owner(row, command, self.index)
        except (OSError, ValueError, RuntimeError):
            return None

    def _owned(self) -> bool:
        if self.path.parent.is_symlink() or self.path.parent.parent.is_symlink():
            return False
        try:
            info = self.path.lstat()
        except FileNotFoundError:
            return True
        return (stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                and (not hasattr(os, "getuid") or info.st_uid == os.getuid() and not info.st_mode & 0o077))

    def discard(self) -> None:
        try:
            if self._owned():
                self.path.unlink(missing_ok=True)
        except OSError:
            pass  # Credentials and connection changes may never depend on a cache.

    def read(self, owner: str | None) -> list[dict]:
        try:
            if not owner or not self._owned() or self.path.stat().st_size > _MAX_SIZE:
                return []
            payload = json.loads(self.path.read_text(encoding="utf-8"))
            if (isinstance(payload, dict) and payload.get("owner") == owner
                    and 0 <= time.time() - float(payload["saved"]) <= _MAX_AGE):
                return _public_models(payload["models"])
        except (OSError, KeyError, ValueError, TypeError, OverflowError, RecursionError):
            pass
        return []

    def filter_and_save(self, spec: dict, models: list, names: set[str]) -> list[dict]:
        # Reuse the authorized launch snapshot. The live view stays sanitized
        # even if persistence is disabled, not possible, or fails mid-write.
        secrets = tuple(spec["env"].get(name, "") for name in names)
        live = _public_models(models[:2000], secrets, live=True)
        if names and spec.get("catalog_owner"):
            self._save(spec["catalog_owner"], live)
        return live

    def _save(self, owner: str, live: list[dict]) -> None:
        try:
            if not self._owned():
                return
            public = [
                {key: model[key] for key in ("id", "name", "reasoning_efforts", "default_reasoning_effort") if key in model}
                for model in live
            ]
            payload = json.dumps({"owner": owner, "saved": time.time(), "models": public}, ensure_ascii=False)
            if not public or len(payload.encode()) > _MAX_SIZE:
                self.discard()
                return
            self.path.parent.mkdir(exist_ok=True, mode=0o700)
            atomic_write_text(self.path, payload, mode=0o600, preserve_line_endings=False)
        except (OSError, ValueError, TypeError):
            self.discard()
