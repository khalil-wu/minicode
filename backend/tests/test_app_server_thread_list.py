from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST, JsonRpcSession
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository


class _QueueTransport:
    def __init__(self) -> None:
        self.incoming: asyncio.Queue[str | None] = asyncio.Queue()
        self.outgoing: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

    async def read_message(self) -> str | None:
        return await self.incoming.get()

    async def write_message(self, message: str) -> None:
        await self.outgoing.put(json.loads(message))

    async def close(self) -> None:
        pass


class _RpcHarness:
    def __init__(self, service: AppServerService) -> None:
        self.transport = _QueueTransport()
        self.session = JsonRpcSession(self.transport)
        service.bind(self.session)
        self._task = asyncio.create_task(self.session.serve_forever())
        self._next_id = 1

    async def init(self) -> None:
        await self.rpc("initialize", {"clientInfo": {"name": "test", "version": "1.0"}})
        await self.transport.incoming.put(
            json.dumps({"jsonrpc": "2.0", "method": "initialized", "params": {}})
        )
        await asyncio.sleep(0.01)

    async def rpc_raw(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        req_id = self._next_id
        self._next_id += 1
        await self.transport.incoming.put(
            json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
        )
        deadline = asyncio.get_running_loop().time() + 5.0
        while True:
            remaining = max(0.05, deadline - asyncio.get_running_loop().time())
            msg = await asyncio.wait_for(self.transport.outgoing.get(), timeout=remaining)
            if msg.get("id") == req_id:
                return msg

    async def rpc(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        msg = await self.rpc_raw(method, params)
        if "error" in msg:
            raise AssertionError(f"RPC {method} failed: {msg['error']}")
        return msg["result"]

    async def close(self) -> None:
        await self.transport.incoming.put(None)
        await self._task


def _make_service(tmp_path: Path) -> tuple[AppServerService, ConversationRepository]:
    repo = ConversationRepository(tmp_path / "conversations")
    service = AppServerService(
        repository=repo,
        default_workspace=tmp_path,
    )
    return service, repo


@pytest.mark.asyncio
async def test_thread_list_default_archived_and_transitions(tmp_path: Path) -> None:
    service, _repo = _make_service(tmp_path)
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        ws = str(tmp_path)
        t1 = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]
        t2 = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]
        t3 = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]
        await rpc.rpc("thread/name/set", {"threadId": t1, "name": "Alpha"})
        await rpc.rpc("thread/name/set", {"threadId": t2, "name": "Beta"})
        await rpc.rpc("thread/name/set", {"threadId": t3, "name": "Gamma"})

        await rpc.rpc("thread/archive", {"threadId": t2})

        omitted = await rpc.rpc("thread/list", {})
        explicit_null = await rpc.rpc("thread/list", {"archived": None})
        explicit_false = await rpc.rpc("thread/list", {"archived": False})
        explicit_true = await rpc.rpc("thread/list", {"archived": True})

        assert {row["id"] for row in omitted["data"]} == {t1, t3}
        assert {row["id"] for row in explicit_null["data"]} == {t1, t3}
        assert {row["id"] for row in explicit_false["data"]} == {t1, t3}
        assert [row["id"] for row in explicit_true["data"]] == [t2]
        assert explicit_true["data"][0]["archived"] is True

        await rpc.rpc("thread/unarchive", {"threadId": t2})
        after_unarchive_active = await rpc.rpc("thread/list", {})
        after_unarchive_archived = await rpc.rpc("thread/list", {"archived": True})
        assert {row["id"] for row in after_unarchive_active["data"]} == {t1, t2, t3}
        assert after_unarchive_archived["data"] == []

        bad = await rpc.rpc_raw("thread/list", {"archived": "false"})
        assert bad["error"]["code"] == INVALID_PARAMS
    finally:
        await rpc.close()


@pytest.mark.asyncio
async def test_thread_list_pagination_sorting_and_cursors(tmp_path: Path) -> None:
    service, _repo = _make_service(tmp_path)
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        ws = str(tmp_path)
        # Create 3 threads rapidly (often within the same wall-clock second)
        t1 = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]
        await asyncio.sleep(0.002)
        t2 = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]
        await asyncio.sleep(0.002)
        t3 = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]

        # Rename in non-creation order (t2 -> t3 -> t1) so updated_at differs from created_at
        await asyncio.sleep(0.002)
        await rpc.rpc("thread/name/set", {"threadId": t2, "name": "Beta"})
        await asyncio.sleep(0.002)
        await rpc.rpc("thread/name/set", {"threadId": t3, "name": "Gamma"})
        await asyncio.sleep(0.002)
        await rpc.rpc("thread/name/set", {"threadId": t1, "name": "Alpha"})

        async def _collect_all(sort_key: str, sort_direction: str) -> tuple[list[str], list[dict[str, Any]]]:
            ids: list[str] = []
            pages: list[dict[str, Any]] = []
            cursor: str | None = None
            while True:
                params: dict[str, Any] = {
                    "limit": 1,
                    "sortKey": sort_key,
                    "sortDirection": sort_direction,
                }
                if cursor is not None:
                    params["cursor"] = cursor
                page = await rpc.rpc("thread/list", params)
                pages.append(page)
                ids.extend(row["id"] for row in page["data"])
                cursor = page["nextCursor"]
                if cursor is None:
                    break
            return ids, pages

        created_desc, created_desc_pages = await _collect_all("created_at", "desc")
        created_asc, _ = await _collect_all("created_at", "asc")
        updated_desc, _ = await _collect_all("updated_at", "desc")
        updated_asc, _ = await _collect_all("updated_at", "asc")

        assert created_desc == [t3, t2, t1]
        assert created_asc == [t1, t2, t3]
        assert updated_desc == [t1, t3, t2]
        assert updated_asc == [t2, t3, t1]

        # Each intermediate page carries nextCursor & backwardsCursor; final page has nextCursor=None
        assert created_desc_pages[0]["nextCursor"] is not None
        assert created_desc_pages[1]["nextCursor"] is not None
        assert created_desc_pages[2]["nextCursor"] is None
        assert created_desc_pages[1]["backwardsCursor"] is not None

        # Using page 2's backwardsCursor in opposite direction walks inclusively back to page 1
        reversed_from_page2 = await rpc.rpc(
            "thread/list",
            {
                "sortKey": "created_at",
                "sortDirection": "asc",
                "cursor": created_desc_pages[1]["backwardsCursor"],
                "limit": 10,
            },
        )
        assert [row["id"] for row in reversed_from_page2["data"]] == [t2, t3]

        # Malformed cursor and sortKey-mismatched cursor fail with INVALID_PARAMS
        bad_cursor = await rpc.rpc_raw("thread/list", {"cursor": "not-a-valid-cursor"})
        assert bad_cursor["error"]["code"] == INVALID_PARAMS

        mismatched = await rpc.rpc_raw(
            "thread/list",
            {"sortKey": "updated_at", "cursor": created_desc_pages[0]["nextCursor"]},
        )
        assert mismatched["error"]["code"] == INVALID_PARAMS

        bad_sort = await rpc.rpc_raw("thread/list", {"sortKey": "unknown_key"})
        assert bad_sort["error"]["code"] == INVALID_PARAMS
    finally:
        await rpc.close()


@pytest.mark.asyncio
async def test_thread_list_query_filters_and_combined_pagination(tmp_path: Path) -> None:
    service, repo = _make_service(tmp_path)
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        ws_a = tmp_path / "repo-a"
        ws_b = tmp_path / "repo-b"
        ws_a.mkdir()
        ws_b.mkdir()

        t1 = (
            await rpc.rpc(
                "thread/start",
                {"cwd": str(ws_a), "modelProvider": "openai", "model": "gpt-5.4"},
            )
        )["thread"]["id"]
        await asyncio.sleep(0.002)
        t2 = (
            await rpc.rpc(
                "thread/start",
                {"cwd": str(ws_b), "modelProvider": "anthropic", "model": "claude-sonnet"},
            )
        )["thread"]["id"]
        await asyncio.sleep(0.002)
        t3 = (
            await rpc.rpc(
                "thread/start",
                {"cwd": str(ws_a), "modelProvider": "openai", "model": "gpt-5.4"},
            )
        )["thread"]["id"]
        await asyncio.sleep(0.002)
        # Unnamed thread with user message preview
        t4_rec = repo.create_conversation(
            title="New thread",
            workspace_root=str(ws_a),
            execution_cwd=str(ws_a),
            model_selection={"provider": "openai", "model": "gpt-5.4"},
        )
        repo.append_transcript_message(
            t4_rec.id,
            {"id": "msg-u4", "role": "user", "content": "Investigate alpha pagination regression"},
        )
        t4 = t4_rec.id

        await rpc.rpc("thread/name/set", {"threadId": t1, "name": "Alpha Planner"})
        await rpc.rpc("thread/name/set", {"threadId": t2, "name": "Beta Diagnostics"})
        await rpc.rpc("thread/name/set", {"threadId": t3, "name": "Alpha Builder"})

        # searchTerm matches named title and unnamed user preview (case-insensitive)
        by_search = await rpc.rpc("thread/list", {"searchTerm": "ALPHA"})
        assert {row["id"] for row in by_search["data"]} == {t1, t3, t4}

        # searchTerm does NOT falsely match default "New thread" placeholder
        by_default_placeholder = await rpc.rpc("thread/list", {"searchTerm": "New thread"})
        assert by_default_placeholder["data"] == []

        # Single cwd and array cwd (with trailing slash normalization), plus empty cwd: [] -> 0 rows
        by_cwd_a = await rpc.rpc("thread/list", {"cwd": f"{ws_a}/"})
        assert {row["id"] for row in by_cwd_a["data"]} == {t1, t3, t4}

        by_cwd_both = await rpc.rpc("thread/list", {"cwd": [str(ws_a), str(ws_b)]})
        assert {row["id"] for row in by_cwd_both["data"]} == {t1, t2, t3, t4}

        by_cwd_empty = await rpc.rpc("thread/list", {"cwd": []})
        assert by_cwd_empty["data"] == []

        # modelProviders: [] returns all providers (Codex Desktop sends []); non-empty filters
        by_provider_empty = await rpc.rpc(
            "thread/list",
            {
                "modelProviders": [],
                "sourceKinds": ["cli", "vscode", "appServer"],
                "useStateDbOnly": True,
            },
        )
        assert {row["id"] for row in by_provider_empty["data"]} == {t1, t2, t3, t4}

        by_provider_anthropic = await rpc.rpc("thread/list", {"modelProviders": ["anthropic"]})
        assert [row["id"] for row in by_provider_anthropic["data"]] == [t2]

        # Combined filter + excludedThreadIds + limit=1 pagination
        page1 = await rpc.rpc(
            "thread/list",
            {
                "cwd": str(ws_a),
                "searchTerm": "alpha",
                "modelProviders": ["openai"],
                "excludedThreadIds": [t3],
                "sortKey": "created_at",
                "sortDirection": "asc",
                "limit": 1,
            },
        )
        assert [row["id"] for row in page1["data"]] == [t1]
        assert page1["nextCursor"] is not None

        page2 = await rpc.rpc(
            "thread/list",
            {
                "cwd": str(ws_a),
                "searchTerm": "alpha",
                "modelProviders": ["openai"],
                "excludedThreadIds": [t3],
                "sortKey": "created_at",
                "sortDirection": "asc",
                "limit": 1,
                "cursor": page1["nextCursor"],
            },
        )
        assert [row["id"] for row in page2["data"]] == [t4]
        assert page2["nextCursor"] is None

        too_many_excluded = await rpc.rpc_raw(
            "thread/list",
            {"excludedThreadIds": [f"id-{i}" for i in range(101)]},
        )
        assert too_many_excluded["error"]["code"] == INVALID_PARAMS
    finally:
        await rpc.close()


@pytest.mark.asyncio
async def test_thread_list_row_schema_for_desktop_search_rendering(tmp_path: Path) -> None:
    service, repo = _make_service(tmp_path)
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        ws = str(tmp_path)
        named_id = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]
        await rpc.rpc("thread/name/set", {"threadId": named_id, "name": "Release Audit"})

        unnamed_empty_id = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]

        unnamed_msg = repo.create_conversation(
            title="New thread",
            workspace_root=ws,
            execution_cwd=ws,
        )
        repo.append_transcript_message(
            unnamed_msg.id,
            {"id": "msg-preview", "role": "user", "content": "First prompt preview line"},
        )

        listed = await rpc.rpc("thread/list", {"limit": 10})
        by_id = {row["id"]: row for row in listed["data"]}

        # Named thread
        named_row = by_id[named_id]
        assert named_row["name"] == "Release Audit"
        assert named_row["title"] == "Release Audit"
        assert isinstance(named_row["preview"], str)
        assert isinstance(named_row["createdAt"], int) and named_row["createdAt"] > 1_000_000_000
        assert isinstance(named_row["updatedAt"], int) and named_row["updatedAt"] > 1_000_000_000
        assert isinstance(named_row["recencyAt"], int) and named_row["recencyAt"] > 1_000_000_000

        # Unnamed thread without messages: preview MUST still be a string so Desktop `.preview.trim()` never throws
        empty_row = by_id[unnamed_empty_id]
        assert empty_row["name"] is None
        assert empty_row["preview"] == ""

        # Unnamed thread with user message: preview carries first user message
        msg_row = by_id[unnamed_msg.id]
        assert msg_row["name"] is None
        assert msg_row["preview"] == "First prompt preview line"

        # Simulate Codex Desktop row title extraction: (name?.trim()) || preview.trim() || cwd.trim() || id
        def desktop_title(row: dict[str, Any]) -> str:
            name = (row["name"] or "").strip() if isinstance(row["name"], str) else ""
            return name or row["preview"].strip() or row["cwd"].strip() or row["id"]

        assert desktop_title(named_row) == "Release Audit"
        assert desktop_title(msg_row) == "First prompt preview line"
        assert desktop_title(empty_row) == ws
    finally:
        await rpc.close()


@pytest.mark.asyncio
async def test_thread_list_canonical_sources_relations_attached_originators_and_state_db_only(tmp_path: Path) -> None:
    """Regressions for AUDIT261205-SVC-008: sourceKinds, parent/ancestor/attached, originators, useStateDbOnly."""
    service, repo = _make_service(tmp_path)
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        ws = str(tmp_path)
        parent = repo.create_conversation(title="Parent CLI", workspace_root=ws, execution_cwd=ws, thread_source="cli")
        await asyncio.sleep(0.002)
        child = repo.create_conversation(
            title="Child Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            thread_source="subagent",
            parent_conversation_id=parent.id,
        )
        await asyncio.sleep(0.002)
        grandchild = repo.create_conversation(
            title="Grandchild Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            thread_source="subagent",
            parent_conversation_id=child.id,
        )
        await asyncio.sleep(0.002)
        review_sub = repo.create_conversation(
            title="Review Subagent",
            workspace_root=ws,
            execution_cwd=ws,
            thread_source="subagent_review",
        )
        await asyncio.sleep(0.002)
        unrelated = repo.create_conversation(
            title="Unrelated VSCode", workspace_root=ws, execution_cwd=ws, thread_source="vscode"
        )
        await asyncio.sleep(0.002)
        attached = repo.clone_conversation(parent.id, attach_to_source=True)
        repo.rename_conversation(attached.id, "Attached Helper")

        # 1. useStateDbOnly=True before state DB initialization fails without calling _repair.
        repair_called = False
        orig_repair = repo.directory._repair

        def _spy_repair():
            nonlocal repair_called
            repair_called = True
            return orig_repair()

        repo.directory._repair = _spy_repair
        uninit_err = await rpc.rpc_raw("thread/list", {"useStateDbOnly": True})
        assert uninit_err["error"]["code"] == INTERNAL_ERROR
        assert repair_called is False

        # Normal read initializes state DB via _repair.
        default_listing = await rpc.rpc("thread/list", {})
        assert repair_called is True
        # Default listing returns interactive sources only, excluding subagents & attached threads.
        assert {row["id"] for row in default_listing["data"]} == {parent.id, unrelated.id}

        # After initialization, useStateDbOnly=True succeeds without invoking _repair or get_conversation.
        repair_called = False
        orig_get_conv = repo.get_conversation
        get_conv_calls = 0

        def _spy_get_conv(*args, **kwargs):
            nonlocal get_conv_calls
            get_conv_calls += 1
            return orig_get_conv(*args, **kwargs)

        repo.get_conversation = _spy_get_conv
        state_only_listing = await rpc.rpc("thread/list", {"useStateDbOnly": True})
        assert repair_called is False
        assert get_conv_calls == 0
        assert {row["id"] for row in state_only_listing["data"]} == {parent.id, unrelated.id}
        repo.get_conversation = orig_get_conv

        # 2. Explicit sourceKinds filtering & invalid sourceKinds validation.
        assert [row["id"] for row in (await rpc.rpc("thread/list", {"sourceKinds": ["cli"]}))["data"]] == [parent.id]
        assert [row["id"] for row in (await rpc.rpc("thread/list", {"sourceKinds": ["vscode"]}))["data"]] == [unrelated.id]
        assert {row["id"] for row in (await rpc.rpc("thread/list", {"sourceKinds": ["subAgent"]}))["data"]} == {
            child.id,
            grandchild.id,
            review_sub.id,
        }
        assert [row["id"] for row in (await rpc.rpc("thread/list", {"sourceKinds": ["subAgentReview"]}))["data"]] == [
            review_sub.id
        ]
        assert {
            row["id"] for row in (await rpc.rpc("thread/list", {"sourceKinds": ["subAgentThreadSpawn"]}))["data"]
        } == {child.id, grandchild.id}
        bad_source = await rpc.rpc_raw("thread/list", {"sourceKinds": ["not-a-source"]})
        assert bad_source["error"]["code"] == INVALID_PARAMS

        # 3. Direct parent, ancestor descendants, and attached threads filters (applied before pagination).
        assert [row["id"] for row in (await rpc.rpc("thread/list", {"parentThreadId": parent.id}))["data"]] == [
            child.id
        ]
        anc_page1 = await rpc.rpc(
            "thread/list",
            {"ancestorThreadId": parent.id, "limit": 1, "sortKey": "created_at", "sortDirection": "asc"},
        )
        anc_page2 = await rpc.rpc(
            "thread/list",
            {
                "ancestorThreadId": parent.id,
                "limit": 1,
                "sortKey": "created_at",
                "sortDirection": "asc",
                "cursor": anc_page1["nextCursor"],
            },
        )
        assert [row["id"] for row in anc_page1["data"] + anc_page2["data"]] == [child.id, grandchild.id]
        assert anc_page2["nextCursor"] is None

        assert [row["id"] for row in (await rpc.rpc("thread/list", {"attachedToThreadId": parent.id}))["data"]] == [
            attached.id
        ]

        # 4. includeAttachedThreads requires non-empty searchTerm and surfaces matching attached threads.
        attached_search = await rpc.rpc(
            "thread/list",
            {"includeAttachedThreads": True, "searchTerm": "Attached Helper"},
        )
        assert [row["id"] for row in attached_search["data"]] == [attached.id]
        missing_term = await rpc.rpc_raw("thread/list", {"includeAttachedThreads": True})
        assert missing_term["error"]["code"] == INVALID_REQUEST

        # 5. originators rejection (non-empty rejected; empty list allowed).
        bad_orig = await rpc.rpc_raw("thread/list", {"originators": ["hosted-client"]})
        assert bad_orig["error"]["code"] == INVALID_PARAMS
        empty_orig = await rpc.rpc("thread/list", {"originators": []})
        assert {row["id"] for row in empty_orig["data"]} == {parent.id, unrelated.id}

        # 6. Mutually exclusive relation combinations & invalid relation IDs are rejected.
        for bad_params in (
            {"parentThreadId": parent.id, "ancestorThreadId": parent.id},
            {"attachedToThreadId": parent.id, "parentThreadId": parent.id},
            {"attachedToThreadId": parent.id, "ancestorThreadId": parent.id},
            {"parentThreadId": "not-a-valid-thread-id"},
            {"ancestorThreadId": "../escape"},
            {"attachedToThreadId": "bad id"},
        ):
            res = await rpc.rpc_raw("thread/list", bad_params)
            assert res["error"]["code"] == INVALID_REQUEST, bad_params

        # 7. Existing includedIds and listingScope='forkSource' controls continue working.
        inc = await rpc.rpc("thread/list", {"includedIds": [attached.id]})
        assert [row["id"] for row in inc["data"]] == [attached.id]
        forks = await rpc.rpc("thread/list", {"listingScope": "forkSource", "forkSourceThreadId": parent.id})
        assert {row["id"] for row in forks["data"]} == {child.id, attached.id}
    finally:
        await rpc.close()


@pytest.mark.asyncio
async def test_thread_list_search_matches_named_thread_preview_and_title_or_predicate(tmp_path: Path) -> None:
    """Regression for AUDIT261205-SVC-009: searchTerm matches name/title OR preview even on named threads."""
    service, repo = _make_service(tmp_path)
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        ws = str(tmp_path)
        named_with_preview = repo.create_conversation(
            title="Roadmap",
            workspace_root=ws,
            execution_cwd=ws,
            thread_source="cli",
        )
        named_with_preview.summary = "needle-preview-472"
        repo.save_conversation(named_with_preview)

        title_only = repo.create_conversation(
            title="Alpha Milestone",
            workspace_root=ws,
            execution_cwd=ws,
            thread_source="cli",
        )
        title_only.summary = "unrelated body"
        repo.save_conversation(title_only)

        unnamed = repo.create_conversation(
            title="New thread",
            workspace_root=ws,
            execution_cwd=ws,
            thread_source="cli",
        )
        unnamed.summary = "shared-both-token"
        repo.save_conversation(unnamed)

        named_both = repo.create_conversation(
            title="shared-both-token title",
            workspace_root=ws,
            execution_cwd=ws,
            thread_source="cli",
        )
        named_both.summary = "shared-both-token summary"
        repo.save_conversation(named_both)

        # Warm the directory index once, then test both normal and useStateDbOnly=True.
        await rpc.rpc("thread/list", {})
        for state_only in (False, True):
            preview_hit = await rpc.rpc(
                "thread/list",
                {"searchTerm": "needle-preview-472", "useStateDbOnly": state_only},
            )
            assert [row["id"] for row in preview_hit["data"]] == [named_with_preview.id]

            title_hit = await rpc.rpc(
                "thread/list",
                {"searchTerm": "Roadmap", "useStateDbOnly": state_only},
            )
            assert [row["id"] for row in title_hit["data"]] == [named_with_preview.id]

            both_hit = await rpc.rpc(
                "thread/list",
                {"searchTerm": "shared-both-token", "useStateDbOnly": state_only},
            )
            assert {row["id"] for row in both_hit["data"]} == {unnamed.id, named_both.id}

            placeholder_miss = await rpc.rpc(
                "thread/list",
                {"searchTerm": "New thread", "useStateDbOnly": state_only},
            )
            assert placeholder_miss["data"] == []

        # State DB directory.page() also uses title OR preview predicate.
        dir_preview = repo.directory.page({"search_term": "needle-preview-472", "use_state_db_only": True})
        assert [row["id"] for row in dir_preview["data"]] == [named_with_preview.id]
        dir_title = repo.directory.page({"search_term": "Roadmap", "use_state_db_only": True})
        assert [row["id"] for row in dir_title["data"]] == [named_with_preview.id]
    finally:
        await rpc.close()
