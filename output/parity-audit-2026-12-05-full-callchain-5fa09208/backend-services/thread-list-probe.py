"""Production thread/list handler/serializer with an in-memory repository carrier.

No service startup, RPC transport, user data, network, or filesystem writes.
Reference expectations are source-derived, not execution of the Rust server.
"""
import asyncio
import hashlib
import json
import sys
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from backend.app_server.service import AppServerService
from backend.conversations.directory import ConversationDirectory
from backend.conversations.models import ConversationSummary
from backend.conversations.repository import ConversationRepository

IDS = {name: f"00000000-0000-4000-8000-{index:012d}" for index, name in enumerate(
    ["parent", "child", "grandchild", "unrelated", "attached"], start=1)}
LABELS = {value: key for key, value in IDS.items()}


def summary(name, source, parent="", attached=""):
    return ConversationSummary(
        id=IDS[name], title=name, created_at="2026-01-01T00:00:00Z",
        updated_at="2026-01-01T00:00:00Z", summary="visible fixture",
        thread_source=source, parent_conversation_id=IDS.get(parent, ""),
        attached_to_thread_id=IDS.get(attached, ""), model_selection={"provider": "fixture"},
    )


class MemoryRepository:
    thread_sections = SimpleNamespace(thread_section_map=lambda: {})

    def __init__(self, rows):
        self.rows = rows
        self.calls = []

    def list_conversations(self, *, include_attached=False):
        self.calls.append({"include_attached": include_attached})
        # The actual repository directory excludes attached records by default.
        return [row for row in self.rows if include_attached or not row.attached_to_thread_id]


def service_for(repository):
    service = object.__new__(AppServerService)
    service.repository = repository
    return service


async def main():
    repo = MemoryRepository([
        summary("parent", "cli"), summary("child", "subagent", "parent"),
        summary("grandchild", "subagent", "child"), summary("unrelated", "vscode"),
        summary("attached", "cli", "parent", "parent"),
    ])
    service = service_for(repo)
    cases = [
        ("explicit_source", {"sourceKinds": ["cli"]}),
        ("direct_parent", {"parentThreadId": IDS["parent"]}),
        ("ancestor", {"ancestorThreadId": IDS["parent"]}),
        ("attached_parent", {"attachedToThreadId": IDS["parent"]}),
        ("include_attached_search", {"includeAttachedThreads": True, "searchTerm": "attached"}),
        ("unsupported_originator", {"originators": ["not-supported"]}),
        ("conflicting_relations", {"parentThreadId": IDS["parent"], "ancestorThreadId": IDS["parent"]}),
        ("included_ids_control", {"includedIds": [IDS["attached"]]}),
        ("fork_scope_control", {"listingScope": "forkSource", "forkSourceThreadId": IDS["parent"]}),
    ]
    observed = {}
    for name, params in cases:
        result = await service.handle_thread_list(params, None)
        observed[name] = {"params": params,
            "returned_labels": [LABELS[row["id"]] for row in result["data"]],
            "repository_call": repo.calls[-1]}
    unfiltered = {"parent", "child", "grandchild", "unrelated"}
    for name in ("explicit_source", "direct_parent", "ancestor", "attached_parent", "unsupported_originator", "conflicting_relations"):
        assert set(observed[name]["returned_labels"]) == unfiltered
    assert observed["include_attached_search"]["returned_labels"] == []
    assert observed["included_ids_control"]["returned_labels"] == ["attached"]
    assert set(observed["fork_scope_control"]["returned_labels"]) == {"child", "attached"}

    named = summary("parent", "cli")
    named.title, named.summary = "Roadmap", "needle-preview-472"
    search_service = service_for(MemoryRepository([named]))
    preview_hit = await search_service.handle_thread_list({"searchTerm": "needle-preview-472", "useStateDbOnly": True}, None)
    title_control = await search_service.handle_thread_list({"searchTerm": "Roadmap", "useStateDbOnly": True}, None)
    assert preview_hit["data"] == []
    assert [row["id"] for row in title_control["data"]] == [named.id]

    # Exercise real repository -> directory routing, stopping at the repair boundary.
    repair_calls = []
    real_repo = object.__new__(ConversationRepository)
    real_directory = object.__new__(ConversationDirectory)
    real_repo.directory = real_directory
    real_directory.repository = real_repo
    def repair_boundary():
        repair_calls.append("repair-called")
        raise RuntimeError("fixture stopped before any disk repair")
    real_directory._repair = repair_boundary
    state_only = []
    for flag in (False, True):
        try:
            await service_for(real_repo).handle_thread_list({"useStateDbOnly": flag}, None)
        except RuntimeError as error:
            assert str(error) == "fixture stopped before any disk repair"
            state_only.append({"useStateDbOnly": flag, "repair_boundary_called": True})
    assert len(repair_calls) == 2

    hashes = {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in [
        "backend/app_server/service.py", "backend/conversations/repository.py",
        "backend/conversations/directory.py",
    ]}
    print(json.dumps({"hashes": hashes, "filter_results": observed,
        "named_preview_search": {"useStateDbOnly": True, "preview_only_matches": len(preview_hit["data"]),
            "title_matches_control": len(title_control["data"])},
        "state_db_only_routing": state_only,
        "scope": "Production handler + serializer; memory summary repository. State-only routing uses actual repository/directory with repair boundary replaced. No full RPC, SQLite or filesystem mutation; reference verified separately in source."},
        ensure_ascii=False, indent=2))


asyncio.run(main())
