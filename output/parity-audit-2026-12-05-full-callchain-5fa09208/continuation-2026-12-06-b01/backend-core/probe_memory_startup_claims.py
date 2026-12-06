"""Reproduce startup selection using synthetic conversations and isolated storage.

Run from the repository root with .venv/bin/python. No network/model requests,
real conversation repository, or real memory directory are used.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import sqlite3
import sys
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT))

from backend.memory import file_memory
from backend.memory.generation import MemoryGenerationCoordinator, Phase1Result
from backend.memory.settings import MemorySettings, MemoryVersion

NOW = 1_800_000_000


class NoModel:
    def __getattr__(self, name: str):
        raise AssertionError(f"Unexpected model access: {name}")


async def run_case(version: MemoryVersion, empty_result: bool) -> dict:
    with tempfile.TemporaryDirectory(prefix="probe-memory-", dir=Path(__file__).parent) as tmp:
        owned = Path(tmp)
        workspace = owned / "workspace"
        workspace.mkdir()
        state = owned / "state"
        state.mkdir()
        conversations = [
            SimpleNamespace(
                id=f"synthetic-{i}",
                workspace_root=str(workspace),
                conversation_type="main", archived=False, memory_mode="enabled",
                memory_polluted=False, ephemeral=False, content_revision=1,
                content_updated_at=datetime.fromtimestamp(NOW - (7 + i) * 3600, UTC).isoformat(),
                updated_at=datetime.fromtimestamp(NOW - (7 + i) * 3600, UTC).isoformat(),
                message_count=1,
                transcript=[{"role": "user", "content": f"Synthetic memory evidence {i}"}],
            )
            for i in range(4)
        ]
        by_id = {c.id: c for c in conversations}
        repository = SimpleNamespace(
            list_conversations=lambda **_: conversations,
            get_conversation=lambda thread_id: by_id.get(thread_id),
            get_conversation_summary=lambda thread_id: by_id.get(thread_id),
        )
        extracted: list[str] = []
        phase2_calls: list[bool] = []

        async def extract(conversation, rollout, *, startup_source):
            extracted.append(conversation.id)
            return Phase1Result("", "", None) if empty_result else Phase1Result(
                "Synthetic durable fact", "Synthetic rollout summary", "synthetic"
            )

        async def skip_phase2():
            phase2_calls.append(True)

        with patch.object(file_memory, "DATA_ROOT", state), patch.object(file_memory, "MEMORY_DIR", state / "memory"):
            coordinator = MemoryGenerationCoordinator(
                repository=repository, llm=NoModel(), workspace_root=workspace,
                settings=MemorySettings(version=version), now=lambda: NOW,
            )
            coordinator._extract_phase1 = extract
            coordinator._run_phase2 = skip_phase2
            snapshots = []
            for _ in range(3):
                await coordinator.run_startup(current_conversation_id="current-synthetic")
                with sqlite3.connect(coordinator.store.path) as connection:
                    jobs = connection.execute(
                        "SELECT job_key, status, last_success_revision FROM jobs "
                        "WHERE kind='memory_stage1' ORDER BY job_key"
                    ).fetchall()
                snapshots.append({"extracted_ids": sorted(extracted), "jobs": jobs})
            assert snapshots[0] == snapshots[1] == snapshots[2], snapshots
            assert sorted(extracted) == ["synthetic-0", "synthetic-1"], extracted
            assert len(phase2_calls) == 3
            await coordinator._run_phase1(conversations[2], startup_source=None)
            assert sorted(extracted) == ["synthetic-0", "synthetic-1", "synthetic-2"]
            return {
                "version": str(version), "extractor_returns_empty": empty_result,
                "max_rollouts_per_startup": coordinator.settings.max_rollouts_per_startup,
                "eligible_ids": [c.id for c in conversations],
                "startup_snapshots": snapshots,
                "direct_older_phase1_extracted_ids": sorted(extracted),
                "phase2_stub_calls": len(phase2_calls),
            }


async def main() -> None:
    cases = []
    for version in MemoryVersion:
        for empty_result in (False, True):
            cases.append(await run_case(version, empty_result))
    payload = {
        "scope": "Actual coordinator startup, stage1 claim/completion and SQLite; synthetic repository; extraction/phase2 stubbed",
        "network_calls": 0, "real_user_memories_read": False,
        "source_sha256": {
            p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest()
            for p in ("backend/memory/generation.py", "backend/memory/job_store.py", "backend/memory/file_memory.py", "backend/memory/settings.py")
        },
        "cases": cases,
    }
    output = Path(__file__).with_suffix(".json")
    output.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"cases_passed": len(cases), "output": str(output)}))


if __name__ == "__main__":
    asyncio.run(main())
