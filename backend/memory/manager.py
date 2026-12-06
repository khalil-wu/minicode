"""Facade for the MiniCode project memory workspace."""

from __future__ import annotations

from backend.memory.file_memory import FileMemory, MemoryResetResult
from backend.memory.settings import MemoryVersion


class MemoryManager:
    def __init__(self, file_memory: FileMemory | None = None) -> None:
        self._file_memory = file_memory or FileMemory()

    @classmethod
    def for_workspace(cls, workspace_root, *, version: MemoryVersion) -> MemoryManager:
        return cls(FileMemory.for_workspace(workspace_root, version=version))

    def load_context(self) -> str:
        return self._file_memory.get_context()

    @property
    def file_memory(self) -> FileMemory:
        return self._file_memory

    def read_file(self, filename: str) -> str | None:
        return self._file_memory.read_file(filename)

    def reset(self) -> MemoryResetResult:
        roots = [FileMemory.version_root(version) for version in MemoryVersion]
        if self._file_memory.memory_dir not in roots:
            return self._file_memory.reset()
        results = [FileMemory(root, version=version, initialize=False).reset()
            for version, root in zip(MemoryVersion, roots) if root.exists()]
        extensions_root = FileMemory.version_root(MemoryVersion.V1).with_name(
            FileMemory.version_root(MemoryVersion.V1).name + "_extensions"
        )
        if extensions_root.exists():
            results.append(FileMemory(extensions_root, version=MemoryVersion.V1, initialize=False).reset())
        return MemoryResetResult(sum(result.files_removed for result in results),
            sum(result.directories_removed for result in results), any(result.cleanup_pending for result in results))

    def record_citation_usage(self, rollout_ids: list[str]) -> int:
        from backend.memory.job_store import MEMORY_DB_NAME, MemoryJobStore

        store = MemoryJobStore(
            self._file_memory.memory_dir / MEMORY_DB_NAME,
            reset_lock=self._file_memory.reset_lock,
            version=self._file_memory.version,
        )
        return store.record_stage1_output_usage(rollout_ids)
