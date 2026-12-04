"""Persistent app approvals owned by MiniCode's native CUA provider."""
from __future__ import annotations

import json
import logging
from pathlib import Path

from backend.atomic_io import atomic_write_text, file_mutation_locks
from backend.runtime_paths import agent_runtime_root

logger = logging.getLogger(__name__)


def native_approval_home() -> Path:
    return agent_runtime_root() / "computer-use-native"


def _empty_document() -> dict:
    return {"schema_version": 1, "apps": {}}


class NativeAppApprovalStore:
    def __init__(self, home: Path):
        self.path = home / "app-approvals.json"

    def _read(self):
        if not self.path.exists():
            return _empty_document()
        try:
            document = json.loads(self.path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError, UnicodeDecodeError, ValueError) as exc:
            logger.warning(
                "Native CUA approval store %s is unreadable or corrupt; degrading safely to empty approvals: %s",
                self.path,
                exc,
            )
            return _empty_document()
        if (
            not isinstance(document, dict)
            or document.get("schema_version") != 1
            or not isinstance(document.get("apps"), dict)
        ):
            logger.warning(
                "Native CUA approval store %s has invalid schema; degrading safely to empty approvals",
                self.path,
            )
            return _empty_document()
        clean_apps: dict[str, dict] = {}
        for app_id, record in document["apps"].items():
            if (
                isinstance(app_id, str)
                and app_id
                and isinstance(record, dict)
                and isinstance(record.get("app_id"), str)
                and record["app_id"]
                and isinstance(record.get("display_name"), str)
            ):
                clean_apps[app_id] = record
        return {"schema_version": 1, "apps": clean_apps}

    def get(self, app_id: str):
        with file_mutation_locks([self.path]):
            return self._read()["apps"].get(app_id)

    def list_apps(self):
        with file_mutation_locks([self.path]):
            return sorted(self._read()["apps"].values(), key=lambda app: (app["display_name"].casefold(), app["app_id"]))

    def grant(self, identity):
        record = {"app_id": identity["app_id"], "display_name": identity["name"],
            "icon_data_url": identity.get("icon_data_url"), "executable": identity["executable"], "aumid": identity.get("aumid")}
        if "bundle_id" in identity:
            record["bundle_id"] = identity["bundle_id"]
        with file_mutation_locks([self.path]):
            document = self._read()
            document["apps"][record["app_id"]] = record
            atomic_write_text(self.path, json.dumps(document, ensure_ascii=False, indent=2) + "\n")
        return record

    def remove(self, app_id: str):
        with file_mutation_locks([self.path]):
            document = self._read()
            document["apps"].pop(app_id, None)
            atomic_write_text(self.path, json.dumps(document, ensure_ascii=False, indent=2) + "\n")
        return self.list_apps()
