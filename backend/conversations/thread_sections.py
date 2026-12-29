"""User sidebar sections and their ordered, current resource membership."""
from __future__ import annotations

from copy import deepcopy
import json
import logging
from pathlib import Path
import time
from typing import Any
from uuid import UUID

from backend.atomic_io import atomic_write_text, canonical_file_path_key, file_mutation_locks
from backend.conversations.sidebar_order import replace_visible_slots
from backend.ids import new_uuid7
from backend.workspace.recent_projects import RecentProjectStore

logger = logging.getLogger(__name__)

BUILTIN_PINNED_SECTION_ID = "01984de2-8f74-7c91-a3b2-5c5e937cf318"
BUILTIN_PINNED_SECTION_NAME = "Pinned"
MAX_SECTION_NAME_CHARS = 120
MAX_SECTIONS = 200
MAX_APPEARANCE_BYTES = 64
MAX_APPEARANCE_TOTAL_BYTES = 512
_UPDATABLE_SECTION_FIELDS = frozenset({"appearance"})
_ALLOWED_APPEARANCE_FIELDS = frozenset({"icon", "color"})


def is_builtin_pinned_section_id(section_id: str | None) -> bool:
    return section_id in {BUILTIN_PINNED_SECTION_ID, "pinned"}


class ThreadSectionStore:
    def __init__(self, repository):
        self.repository = repository
        self.path = repository.storage_root / ".thread-sections.json"

    @staticmethod
    def _validate_name_and_appearance(name: Any, appearance: Any = None, *, validate_appearance: bool = True) -> tuple[str, Any]:
        if not isinstance(name, str):
            raise ValueError("Section name must be a string")
        cleaned = name.strip()
        if not cleaned:
            raise ValueError("Section name must not be empty")
        if len(cleaned) > MAX_SECTION_NAME_CHARS:
            raise ValueError(f"Section name must not exceed {MAX_SECTION_NAME_CHARS} characters")
        if not validate_appearance or appearance is None:
            return cleaned, None
        if isinstance(appearance, str):
            if len(appearance.encode("utf-8")) > MAX_APPEARANCE_BYTES:
                raise ValueError(f"Section appearance must not exceed {MAX_APPEARANCE_BYTES} bytes")
            return cleaned, appearance
        if not isinstance(appearance, dict):
            raise ValueError("Section appearance must be an object, string, or null")
        unknown = [str(k) for k in appearance.keys() if str(k) not in _ALLOWED_APPEARANCE_FIELDS]
        if unknown:
            raise ValueError(f"Section appearance contains unsupported field(s): {', '.join(sorted(unknown))}")
        normalized: dict[str, str | None] = {}
        for key in ("icon", "color"):
            val = appearance.get(key)
            if val is None:
                normalized[key] = None
            elif not isinstance(val, str):
                raise ValueError(f"Section appearance {key} must be a string or null")
            elif len(val.encode("utf-8")) > MAX_APPEARANCE_BYTES:
                raise ValueError(f"Section appearance {key} must not exceed {MAX_APPEARANCE_BYTES} bytes")
            else:
                normalized[key] = val
        if len(json.dumps(normalized, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) > MAX_APPEARANCE_TOTAL_BYTES:
            raise ValueError(f"Section appearance payload must not exceed {MAX_APPEARANCE_TOTAL_BYTES} bytes")
        return cleaned, normalized

    def _read(self):
        if not self.path.exists():
            return []
        try:
            raw = self.path.read_text(encoding="utf-8")
            parsed = json.loads(raw)
        except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError, TypeError):
            logger.warning("Corrupted thread sections store at %s; recovering with empty list", self.path, exc_info=True)
            return []
        if not isinstance(parsed, list):
            logger.warning("Unexpected non-list thread sections store at %s; recovering with empty list", self.path)
            return []
        valid: list[dict] = []
        for item in parsed:
            if not isinstance(item, dict):
                continue
            sid = item.get("id")
            sname = item.get("name")
            if not isinstance(sid, str) or not sid or not isinstance(sname, str) or not sname.strip():
                continue
            cleaned_item = dict(item)
            raw_keys = cleaned_item.get("item_keys")
            if isinstance(raw_keys, list):
                cleaned_item["item_keys"] = list(dict.fromkeys(k for k in raw_keys if isinstance(k, str) and k))
            else:
                cleaned_item["item_keys"] = []
            valid.append(cleaned_item)
        return valid

    def _write(self, sections):
        atomic_write_text(self.path, json.dumps(sections, ensure_ascii=False), encoding="utf-8")

    def list(self):
        with file_mutation_locks([self.path]):
            return self._read()

    def create(self, name, *, appearance=None, after_section_id=None, before_section_id=None, item_keys=None,
               logical_section_id: UUID | None = None):
        if before_section_id is not None and after_section_id is not None:
            raise ValueError("Section placement cannot specify both before and after")
        name, validated_appearance = self._validate_name_and_appearance(name, appearance, validate_appearance=True)
        if item_keys is None:
            item_keys = []
        if not isinstance(item_keys, list) or any(not isinstance(key, str) for key in item_keys):
            raise ValueError("Section members must be a list of resource keys")
        keys = []
        for key in item_keys:
            kind, _, identity = key.partition(":")
            if kind not in {"thread", "project"} or not identity:
                raise ValueError("Section members must reference a thread or project")
            keys.append("project:" + canonical_file_path_key(identity) if kind == "project" else key)
        keys = list(dict.fromkeys(keys))
        thread_ids = [key[7:] for key in keys if key.startswith("thread:")]
        project_ids = [key[8:] for key in keys if key.startswith("project:")]
        repository = self.repository
        projects = RecentProjectStore() if project_ids else None
        # Existing placement/pinning owners acquire record locks before section
        # locks. Keep that order for the source Jn → owEK.O7 single mutation.
        with repository._store_lock(*thread_ids), file_mutation_locks([self.path]), file_mutation_locks(
            [repository._pinned_order_path, *([projects._store_path] if projects is not None else [])]
        ):
            records = {identifier: repository.get_conversation(identifier) for identifier in thread_ids}
            if any(record is None for record in records.values()):
                raise ValueError("Conversation not found")
            registered = {canonical_file_path_key(project.path): project for project in projects.list()} if projects is not None else {}
            if any(identifier not in registered for identifier in project_ids):
                raise ValueError("Project not found")
            sections = self._read()
            if len(sections) >= MAX_SECTIONS:
                raise ValueError(f"Cannot exceed {MAX_SECTIONS} thread sections")
            # Desktop 40556 jVb3.Kb restores the logical section, not a new sidebar identity.
            section_id = str(logical_section_id) if logical_section_id is not None else new_uuid7()
            moved = set(keys)
            if logical_section_id is not None:
                if logical_section_id.version != 7 or is_builtin_pinned_section_id(section_id):
                    raise ValueError("Invalid custom section ID")
                if any(item["id"] == section_id for item in sections):
                    raise ValueError("Section already exists")
                # A later placement by another window must survive a stale undo.
                if (any(record.pinned for record in records.values()) or any(registered[key].pinned for key in project_ids)
                        or any(not moved.isdisjoint(item["item_keys"]) for item in sections)):
                    raise ValueError("Section members changed before undo")
            section = {"id": section_id, "name": name, "appearance": validated_appearance, "item_keys": keys}
            if keys:
                section["item_entered_at"] = {key: int(time.time()) for key in keys}
            # jFzS.Jn → owEK.zy uses the current order and keeps O7's append if the anchor disappeared.
            anchor_id, offset = (before_section_id, 0) if before_section_id is not None else (after_section_id, 1)
            position = next((index + offset for index, item in enumerate(sections) if item["id"] == anchor_id), len(sections))
            next_sections = deepcopy(sections)
            for previous in next_sections:
                previous["item_keys"] = [key for key in previous["item_keys"] if key not in moved]
                entered = previous.get("item_entered_at")
                if isinstance(entered, dict):
                    previous["item_entered_at"] = {key: value for key, value in entered.items() if key not in moved}
            next_sections.insert(position, section)
            pinned = {identifier: record.pinned_at for identifier, record in records.items() if record.pinned}
            paths = [self.path, repository._pinned_order_path, *([projects._store_path] if projects is not None else [])]
            snapshots = {path: path.read_text(encoding="utf-8") if path.exists() else None for path in paths}
            try:
                def save_placement():
                    self._write(next_sections)
                    for identifier in project_ids:
                        if registered[identifier].pinned:
                            projects.update(registered[identifier].path, {"pinned": False})
                repository._unpin_conversations_after(thread_ids, save_placement)
            except Exception:
                # A placement failure has not committed any pin revision.
                # If a later manifest already published, restore its semantic
                # pin state through the same owner with a newer revision.
                for identifier, pinned_at in pinned.items():
                    def restore_pin(record, original_pinned_at=pinned_at):
                        if record.pinned and record.pinned_at == original_pinned_at:
                            return False
                        record.pinned, record.pinned_at = True, original_pinned_at
                        return True
                    repository._mutate_meta(identifier, restore_pin, touch_updated_at=False)
                for path, snapshot in snapshots.items():
                    if snapshot is None:
                        path.unlink(missing_ok=True)
                    else:
                        atomic_write_text(path, snapshot, encoding="utf-8")
                raise
        return section

    def update(self, section_id, name, **updates):
        if is_builtin_pinned_section_id(section_id):
            raise ValueError("Built-in Pinned section cannot be updated")
        unknown_updates = set(updates.keys()) - _UPDATABLE_SECTION_FIELDS
        if unknown_updates:
            raise ValueError(f"Unsupported section update field(s): {', '.join(sorted(unknown_updates))}")
        has_appearance = "appearance" in updates
        name, validated_appearance = self._validate_name_and_appearance(
            name,
            updates.get("appearance") if has_appearance else None,
            validate_appearance=has_appearance,
        )
        with file_mutation_locks([self.path]):
            sections = self._read()
            section = next((item for item in sections if item["id"] == section_id), None)
            if section is None:
                raise ValueError("Section not found")
            section["name"] = name
            if has_appearance:
                section["appearance"] = validated_appearance
            self._write(sections)
            return deepcopy(section)

    def delete(self, section_id):
        if is_builtin_pinned_section_id(section_id):
            raise ValueError("Built-in Pinned section cannot be deleted")
        with file_mutation_locks([self.path]):
            sections = self._read()
            if not any(item["id"] == section_id for item in sections):
                raise ValueError("Section not found")
            self._write([item for item in sections if item["id"] != section_id])

    def reorder(self, moved_id, before_id, visible_ids):
        with file_mutation_locks([self.path]):
            sections = self._read()
            order = replace_visible_slots([section["id"] for section in sections], visible_ids, moved_id, before_id)
            by_id = {section["id"]: section for section in sections}
            self._write([by_id[identifier] for identifier in order])

    def move(self, item_key, section_id, *, before_item_key=None, before_move=None, append=False):
        with file_mutation_locks([self.path]):
            sections = self._read()
            destination = next((section for section in sections if section["id"] == section_id), None)
            if section_id is not None and destination is None:
                raise ValueError("Section not found")
            if before_item_key == item_key:
                return
            if before_item_key is not None and (destination is None or before_item_key not in destination["item_keys"]):
                raise ValueError("The destination item changed before this move")
            if before_move is not None:
                before_move()
            prev_section = next((section for section in sections if item_key in section["item_keys"]), None)
            prev_entered_at = None
            if (
                prev_section is not None
                and destination is not None
                and prev_section["id"] == destination["id"]
                and isinstance(prev_section.get("item_entered_at"), dict)
            ):
                raw_ts = prev_section["item_entered_at"].get(item_key)
                if isinstance(raw_ts, (int, float)) and not isinstance(raw_ts, bool):
                    prev_entered_at = int(raw_ts)
            for section in sections:
                section["item_keys"] = [key for key in section["item_keys"] if key != item_key]
                entered_map = section.get("item_entered_at")
                if isinstance(entered_map, dict):
                    entered_map.pop(item_key, None)
            if destination is not None:
                position = (
                    (len(destination["item_keys"]) if append else 0)
                    if before_item_key is None
                    else destination["item_keys"].index(before_item_key)
                )
                destination["item_keys"].insert(position, item_key)
                entered_map = destination.get("item_entered_at")
                if not isinstance(entered_map, dict):
                    entered_map = {}
                    destination["item_entered_at"] = entered_map
                entered_map[item_key] = prev_entered_at if prev_entered_at is not None else int(time.time())
            self._write(sections)

    def move_thread(self, conversation_id, section_id, *, before_item_key=None, append=False):
        repository = self.repository
        with repository._store_lock(conversation_id):
            if repository.get_conversation_summary(conversation_id) is None:
                raise ValueError("Conversation not found")
            if is_builtin_pinned_section_id(section_id):
                before_id = before_item_key.removeprefix("thread:") if before_item_key is not None else None
                if before_id == conversation_id:
                    self.move("thread:" + conversation_id, None)
                    return
                if before_id is not None:
                    pinned = repository.get_pinned_order(repository.list_conversations())["pinned_conversation_ids"]
                    if before_id not in pinned:
                        raise ValueError("The destination item changed before this move")
                with file_mutation_locks([self.path]):
                    previous_sections = deepcopy(self._read())
                self.move("thread:" + conversation_id, None)
                try:
                    prepend = (before_id is None and not append)
                    repository.set_conversation_pinned(
                        conversation_id,
                        True,
                        before_conversation_id=before_id,
                        prepend=prepend,
                    )
                    if before_id is not None or append:
                        pinned = repository.get_pinned_order(repository.list_conversations())["pinned_conversation_ids"]
                        if conversation_id in pinned:
                            repository.reorder_pinned_conversations(conversation_id, before_id, pinned)
                except Exception:
                    with file_mutation_locks([self.path]):
                        self._write(previous_sections)
                    raise
                return
            with file_mutation_locks([self.path]):
                previous_sections = deepcopy(self._read())
            self.move("thread:" + conversation_id, section_id, before_item_key=before_item_key, append=append)
            try:
                repository.set_conversation_pinned(conversation_id, False)
            except Exception:
                with file_mutation_locks([self.path]):
                    self._write(previous_sections)
                raise

    def move_project(self, path, section_id, *, before_item_key=None, append=False):
        projects = RecentProjectStore()
        identity = canonical_file_path_key(path)
        pinned = is_builtin_pinned_section_id(section_id)
        # Match create()'s lock order. Keep both locks through compensation so
        # another window cannot publish an intervening pin or project edit.
        with file_mutation_locks([self.path]), file_mutation_locks([projects._store_path]):
            project = next((entry for entry in projects.list() if canonical_file_path_key(entry.path) == identity), None)
            if project is None and section_id is not None:
                raise ValueError("Project not found.")
            previous = None

            def update_pin():
                nonlocal previous
                if project is None or project.pinned == pinned:
                    return
                snapshot = projects._store_path.read_text(encoding="utf-8")
                projects.update(path, {"pinned": pinned})
                previous = snapshot

            try:
                self.move(
                    "project:" + identity,
                    None if pinned else section_id,
                    before_item_key=before_item_key,
                    before_move=update_pin,
                    append=append,
                )
            except Exception:
                if previous is not None:
                    atomic_write_text(projects._store_path, previous, encoding="utf-8")
                raise

    def remove_project(self, path):
        key = "project:" + canonical_file_path_key(path)
        with file_mutation_locks([self.path]):
            sections = self._read()
            if not any(key in section["item_keys"] for section in sections):
                return False
            for section in sections:
                section["item_keys"] = [item for item in section["item_keys"] if item != key]
            self._write(sections)
            return True

    def reorder_items(self, section_id, moved_key, before_key, visible_keys):
        with file_mutation_locks([self.path]):
            sections = self._read()
            section = next((item for item in sections if item["id"] == section_id), None)
            if section is None:
                raise ValueError("Section not found")
            section["item_keys"] = replace_visible_slots(section["item_keys"], visible_keys, moved_key, before_key)
            self._write(sections)

    def copy_thread_placement(self, source_id, destination_id):
        source_key = "thread:" + source_id
        dest_key = "thread:" + destination_id
        if dest_key == source_key:
            return
        with file_mutation_locks([self.path]):
            sections = self._read()
            for item in sections:
                item["item_keys"] = [k for k in item["item_keys"] if k != dest_key]
                entered = item.get("item_entered_at")
                if isinstance(entered, dict):
                    entered.pop(dest_key, None)
            section = next((item for item in sections if source_key in item["item_keys"]), None)
            if section is not None:
                section["item_keys"].insert(section["item_keys"].index(source_key) + 1, dest_key)
                entered_map = section.get("item_entered_at")
                if not isinstance(entered_map, dict):
                    entered_map = {}
                    section["item_entered_at"] = entered_map
                entered_map[dest_key] = int(time.time())
                self._write(sections)

    def find_thread_placement(self, conversation_id):
        key = "thread:" + conversation_id
        with file_mutation_locks([self.path]):
            for section in self._read():
                if key in section["item_keys"]:
                    return {"section_id": section["id"], "item_keys": list(section["item_keys"])}
            return None

    def restore_thread_placement(self, conversation_id, section_id, *, before_item_key=None, previous_item_keys=None):
        key = "thread:" + conversation_id
        with file_mutation_locks([self.path]):
            sections = self._read()
            destination = next((section for section in sections if section["id"] == section_id), None)
            if destination is None:
                return False
            for section in sections:
                section["item_keys"] = [item for item in section["item_keys"] if item != key]
                entered_map = section.get("item_entered_at")
                if isinstance(entered_map, dict):
                    entered_map.pop(key, None)
            existing = destination["item_keys"]
            existing_set = set(existing)
            target_before = before_item_key if before_item_key is not None and before_item_key in existing_set else None
            if target_before is None and previous_item_keys and key in previous_item_keys:
                previous_index = previous_item_keys.index(key)
                next_surviving = next(
                    (candidate for candidate in previous_item_keys[previous_index + 1:] if candidate in existing_set),
                    None,
                )
                if next_surviving is not None:
                    target_before = next_surviving
                else:
                    prev_surviving = next(
                        (candidate for candidate in reversed(previous_item_keys[:previous_index]) if candidate in existing_set),
                        None,
                    )
                    if prev_surviving is not None:
                        prev_pos = existing.index(prev_surviving)
                        if prev_pos + 1 < len(existing):
                            target_before = existing[prev_pos + 1]
            position = len(existing) if target_before is None else existing.index(target_before)
            existing.insert(position, key)
            entered_map = destination.get("item_entered_at")
            if not isinstance(entered_map, dict):
                entered_map = {}
                destination["item_entered_at"] = entered_map
            entered_map[key] = int(time.time())
            self._write(sections)
            return True

    def remove_thread(self, conversation_id):
        key = "thread:" + conversation_id
        with file_mutation_locks([self.path]):
            sections = self._read()
            if not any(key in section["item_keys"] for section in sections):
                return
            for section in sections:
                section["item_keys"] = [item for item in section["item_keys"] if item != key]
                entered_map = section.get("item_entered_at")
                if isinstance(entered_map, dict):
                    entered_map.pop(key, None)
            self._write(sections)

    def thread_section_map(self):
        """Return `{thread_id: (section_metadata, section_entered_at_sec)}` for custom sections."""
        mapping = {}
        with file_mutation_locks([self.path]):
            for section in self._read():
                section_meta = {
                    "id": section["id"],
                    "name": section["name"],
                    "appearance": deepcopy(section.get("appearance")),
                }
                entered_map = section.get("item_entered_at") if isinstance(section.get("item_entered_at"), dict) else {}
                for item_key in section.get("item_keys", ()):
                    if isinstance(item_key, str) and item_key.startswith("thread:"):
                        tid = item_key[7:]
                        raw_ts = entered_map.get(item_key)
                        entered_at = (
                            int(raw_ts)
                            if isinstance(raw_ts, (int, float)) and not isinstance(raw_ts, bool)
                            else None
                        )
                        mapping[tid] = (section_meta, entered_at)
        return mapping

    def thread_section_for(self, conversation_id, *, pinned=False, pinned_entered_at=None):
        """Return `(section_metadata | None, section_entered_at_sec | None)` for one thread."""
        key = "thread:" + conversation_id
        with file_mutation_locks([self.path]):
            for section in self._read():
                if key in section.get("item_keys", ()):
                    entered_map = section.get("item_entered_at") if isinstance(section.get("item_entered_at"), dict) else {}
                    raw_ts = entered_map.get(key)
                    entered_at = (
                        int(raw_ts)
                        if isinstance(raw_ts, (int, float)) and not isinstance(raw_ts, bool)
                        else None
                    )
                    return (
                        {
                            "id": section["id"],
                            "name": section["name"],
                            "appearance": deepcopy(section.get("appearance")),
                        },
                        entered_at,
                    )
        if pinned:
            return (
                {
                    "id": BUILTIN_PINNED_SECTION_ID,
                    "name": BUILTIN_PINNED_SECTION_NAME,
                    "appearance": None,
                },
                int(pinned_entered_at) if isinstance(pinned_entered_at, (int, float)) and not isinstance(pinned_entered_at, bool) else None,
            )
        return None, None
