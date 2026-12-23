"""Durable turn params projected from the receiving harness's actual snapshot."""
from __future__ import annotations

import copy
import json
from pathlib import Path

from backend.atomic_io import atomic_write_text, file_mutation_locks


def turn_environment_params(attachment) -> dict:
    scope = attachment.permission_scope
    writable, _, _ = scope.instruction_paths()
    return {"environment_id": attachment.selection.environment_id,
        "platform_os": scope.platform_os, "cwd_uri": scope.cwd_uri,
        "sandbox_mode": attachment.config.sandbox_mode,
        "writable_roots": list(writable) if attachment.config.sandbox_mode == "workspace-write" else []}


class TurnEnvironmentState:
    def __init__(self, repository):
        self.repository = repository

    def path(self, thread_id: str) -> Path:
        return self.repository.storage_root / (self.repository._safe_id(thread_id) + ".turn-environments.json")

    @staticmethod
    def _read(path: Path) -> dict:
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}

    def save(self, thread_id: str, turn_id: str, snapshot) -> None:
        params = [turn_environment_params(attachment) for attachment in snapshot.turn_environments()]
        if self.repository.is_live_ephemeral(thread_id):
            with self.repository._store_lock(thread_id):
                if self.repository.is_live_ephemeral(thread_id):
                    turns = self.repository._ephemeral_turn_environments.setdefault(thread_id, {})
                    turns.pop(turn_id, None)
                    turns[turn_id] = params
            return
        path = self.path(thread_id)
        with file_mutation_locks([path]):
            turns = self._read(path)
            turns.pop(turn_id, None)
            turns[turn_id] = params
            atomic_write_text(path, json.dumps(turns, ensure_ascii=False, separators=(",", ":")) + "\n")

    def get(self, thread_id: str, turn_id: str | None, environment_id: str) -> dict | None:
        if self.repository.is_live_ephemeral(thread_id):
            with self.repository._store_lock(thread_id):
                turns = copy.deepcopy(self.repository._ephemeral_turn_environments.get(thread_id, {}))
        else:
            path = self.path(thread_id)
            with file_mutation_locks([path]):
                turns = self._read(path)
        # Native getTurnSandboxPolicy first selects the requested cached turn,
        # then the most recent turn with actual params when that turn is absent.
        selected = turns.get(turn_id) if turn_id is not None else None
        if selected is None and turns:
            selected = next(reversed(turns.values()))
        return next((params for params in selected or () if params["environment_id"] == environment_id), None)

    def clone(self, source_id: str, destination_id: str) -> None:
        source, destination = self.path(source_id), self.path(destination_id)
        with file_mutation_locks([source, destination]):
            if source.exists():
                atomic_write_text(destination, source.read_text(encoding="utf-8"))

    def delete(self, thread_id: str) -> None:
        if self.repository.is_live_ephemeral(thread_id):
            with self.repository._store_lock(thread_id):
                self.repository._ephemeral_turn_environments.pop(thread_id, None)
            return
        path = self.path(thread_id)
        with file_mutation_locks([path]):
            path.unlink(missing_ok=True)
