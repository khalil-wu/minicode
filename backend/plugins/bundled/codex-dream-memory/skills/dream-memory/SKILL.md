---
name: dream-memory
description: System-managed local memory consolidation workflow (Stage-1 rollout summaries and Stage-2 cross-session synthesis).
---

# Dream Memory Consolidation

This system-managed bundled plugin governs local memory consolidation inside MiniCode's V2 memory pipeline.

## Consolidation Stages

1. **Stage-1 Rollout Extraction**: Distill completed non-polluted, non-internal conversations into bounded structured rollout summaries (`raw_memories`), preserving concrete user preferences, repository conventions, verified debugging findings, and workflow constraints while omitting ephemeral tool noise.
2. **Stage-2 Dream Synthesis**: Periodically merge Stage-1 rollout memories into durable, deduplicated workspace and user memory summaries (`MEMORY.md` / `memory_summary.md`), resolving contradictions in favor of newer verified evidence and pruning stale entries.
3. **Provenance & Reset Invariants**:
   - Never promote polluted threads (`memory_mode == "polluted"`), internal helper threads, or unverified tool output claims into durable memory.
   - Respect explicit `memory/reset` and per-thread `thread/memoryMode/set` forget requests immediately across both V1 and V2 stores.
