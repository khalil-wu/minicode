from __future__ import annotations

from contextlib import contextmanager
import re
import time
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from backend.api import _state
from backend.api.routes_chat import router
from backend.conversations.context_delta import context_snapshot_delta
from backend.conversations.models import ConversationRecord, ConversationSummary
from backend.conversations.repository import ConversationRepository
from backend.conversations import transcript_index
from backend.services.conversation_search_service import conversation_search_page
from backend.services.chat_api_service import ChatApiServiceError


def session(repository, *, enabled=True):
    return SimpleNamespace(conversation_repo=repository,
                           config=SimpleNamespace(feature_flags=SimpleNamespace(enabled=lambda name: enabled)))


def conversation(repository, title, texts, *, archived=False, root="", created="2026-10-01", kind="main"):
    record = repository.create_conversation(title=title, memory_mode="disabled", workspace_root=root,
                                            conversation_type=kind, transcript=[
        {"id": f"m{index}", "role": "user" if index % 2 == 0 else "assistant", "content": text}
        for index, text in enumerate(texts)])
    record.archived = archived
    record.created_at = created
    repository.save_conversation(record)
    return record


def test_api_finds_body_before_recent_page_without_private_provider_or_tool_matches(tmp_path, monkeypatch):
    repo = ConversationRepository(tmp_path)
    hit = conversation(repo, "No title match", ["older body-only NEEDLE", *[f"later {i}" for i in range(240)]])
    hidden = conversation(repo, "Private fields", ["visible request", "visible reply"])
    hidden.context_snapshot = {"history": [{"role": "developer", "content": "private-only"}]}
    hidden.transcript += [{"id": "system", "role": "system", "content": "system-only"},
                          {"id": "tools", "role": "assistant", "content": "", "blocks": [
                              {"type": "thinking", "content": "thinking-only"},
                              {"type": "text", "content": "runtime-only", "source": "runtime"},
                              {"type": "tool_call", "record": {"id": "tool", "name": "exec", "args": {"command": "tool-only"}}}]}]
    repo.save_conversation(hidden)
    archive = conversation(repo, "Archived", ["needle archived"], archived=True)
    conversation(repo, "Side chat", ["needle side chat"], kind="side_chat")
    other_repo = ConversationRepository(tmp_path / "other")
    other = conversation(other_repo, "Other owner", ["needle other store"])
    owners = {"local": session(repo), "other": session(other_repo), "disabled": session(repo, enabled=False)}
    monkeypatch.setattr(_state.ws_manager, "get_session", owners.get)
    app = FastAPI()
    app.include_router(router)
    with TestClient(app) as client:
        page = client.get("/api/conversations/search", params={"session_id": "local", "query": " needle "}).json()
        assert [(r["conversation"]["id"], r["message_id"]) for r in page["data"]] == [(hit.id, "m0")]
        assert "NEEDLE" in page["data"][0]["snippet"]
        assert "context_snapshot" not in page["data"][0]["conversation"]
        assert set(page["data"][0]["conversation"]) == {
            "id", "title", "created_at", "updated_at", "conversation_type", "archived", "project_id",
            "workspace_root", "execution_cwd", "worktree_path", "git_isolated"}
        for query in ["private-only", "system-only", "thinking-only", "tool-only", "runtime-only"]:
            assert client.get("/api/conversations/search", params={"session_id": "local", "query": query}).json()["data"] == []
        assert client.get("/api/conversations/search", params={"session_id": "local", "query": "needle", "archived": True}).json()["data"][0]["conversation"]["id"] == archive.id
        assert client.get("/api/conversations/search", params={"session_id": "other", "query": "needle"}).json()["data"][0]["conversation"]["id"] == other.id
        assert client.get("/api/conversations/search", params={"session_id": "disabled", "query": "needle"}).status_code == 403
        assert client.get("/api/conversations/search", params={"session_id": "missing", "query": "needle"}).status_code == 404
        assert client.get("/api/conversations/search", params={"session_id": "local", "query": " "}).status_code == 422


@pytest.mark.parametrize("index_first", [True, False])
def test_archive_body_search_survives_metadata_updates_and_restart(tmp_path, monkeypatch, index_first):
    repo = ConversationRepository(tmp_path / "conversations")
    if index_first:
        repo.list_conversations()
    alpha = conversation(repo, "Alpha", ["Question", "Aurora in the reply"], root=str(tmp_path / "a"))
    beta = conversation(repo, "Beta", ["Other"], root=str(tmp_path / "b"))
    gamma = conversation(repo, "Gamma", ["Third"], root=str(tmp_path / "a"))
    if index_first:
        assert repo.search_body_candidate_ids_fts("Aurora") == {alpha.id}
    for record in (alpha, beta, gamma):
        repo.set_archived(record.id, True)

    owner = session(repo)
    monkeypatch.setattr(_state.ws_manager, "get_session", lambda _: owner)
    app = FastAPI()
    app.include_router(router)
    with TestClient(app) as client:
        def search(query="Aurora", *, archived=True, **filters):
            response = client.get("/api/conversations/search", params={
                "session_id": "owner", "query": query, "archived": archived, **filters})
            assert response.status_code == 200
            return [(row["conversation"]["title"], row["message_id"]) for row in response.json()["data"]]

        assert search(project=str(tmp_path / "b")) == []
        assert search() == [("Alpha", "m1")]
        repo.rename_conversation(alpha.id, "Renamed")
        repo.update_model_selection(alpha.id, model="fixture")
        assert search() == [("Renamed", "m1")]
        assert repo.search_threads_fts("Renamed")[0]["preview"] == "Question"
        assert repo.search_threads_fts("Alpha") == []
        repo.set_archived(alpha.id, False)
        assert search() == []
        assert search(archived=False) == [("Renamed", "m1")]
        repo.set_archived(alpha.id, True)
        repo.directory.close()
        owner.conversation_repo = cold = ConversationRepository(repo.storage_root)
        assert search() == [("Renamed", "m1")]
        cold.upsert_transcript_message(alpha.id, {"id": "m1", "role": "assistant", "content": "New Polaris reply"})
        assert search() == []
        assert search("Polaris") == [("Renamed", "m1")]
        cold.directory.close()
        owner.conversation_repo = ConversationRepository(repo.storage_root)
        assert search("Polaris") == [("Renamed", "m1")]
        assert owner.conversation_repo.search_body_candidate_ids_fts("Aurora") == set()


def test_legacy_blank_fts_body_is_repaired_once_from_public_history(tmp_path, monkeypatch):
    repo = ConversationRepository(tmp_path)
    repo.list_conversations()
    hit = conversation(repo, "Archived", ["Question", "Aurora"], archived=True)
    conversation(repo, "Healthy", ["Another reply"])
    private = conversation(repo, "No public text", [""])
    # Old summary-only writes stored an empty body at the current revision.
    with repo.directory.connect() as db:
        db.execute("UPDATE thread_search_fts SET body='' WHERE thread_id=?", (hit.id,))
        db.execute("UPDATE thread_search_meta SET first_user_text='' WHERE thread_id=?", (hit.id,))
        db.execute("PRAGMA user_version=0")
    repo.directory.close()
    reads = []
    read = ConversationRepository._read_public_search_fields_uncached

    def observe(self, identifier):
        reads.append(identifier)
        return read(self, identifier)

    monkeypatch.setattr(ConversationRepository, "_read_public_search_fields_uncached", observe)
    for _ in range(2):
        cold = ConversationRepository(tmp_path)
        assert cold.search_body_candidate_ids_fts("Aurora") == {hit.id}
        assert cold.search_threads_fts("Aurora", archived=True)[0]["preview"] == "Question"
        assert not cold._record_cache
        cold.directory.close()
    assert sorted(reads) == sorted([hit.id, private.id])


def test_archiving_after_interrupted_index_publication_cannot_reuse_stale_body(tmp_path, monkeypatch):
    repo = ConversationRepository(tmp_path)
    item = conversation(repo, "Thread", ["Question", "Before"])
    assert repo.search_body_candidate_ids_fts("Before") == {item.id}

    def interrupted(*args, **kwargs):
        raise OSError("index publication interrupted")

    with monkeypatch.context() as scoped:
        scoped.setattr(repo.directory, "committed", interrupted)
        with pytest.raises(OSError, match="index publication interrupted"):
            repo.upsert_transcript_message(item.id, {"id": "m1", "role": "assistant", "content": "After"})
    repo.set_archived(item.id, True)
    cold = ConversationRepository(tmp_path)
    assert cold.search_body_candidate_ids_fts("After") == {item.id}
    assert cold.search_body_candidate_ids_fts("Before") == set()


def test_search_pagination_keeps_project_archive_sort_and_session_owner(tmp_path):
    repo = ConversationRepository(tmp_path)
    a = conversation(repo, "A", ["needle"], archived=True, root=str(tmp_path / "alpha"), created="2026-10-02")
    b = conversation(repo, "B", ["needle"], archived=True, root=str(tmp_path / "alpha"), created="2026-10-01")
    conversation(repo, "C", ["needle"], archived=True, root=str(tmp_path / "beta"))
    owner = session(repo)
    params = dict(session_id="owner", query="needle", archived=True, project=str(tmp_path / "alpha"), sort="created", limit=1)
    first = conversation_search_page(owner, **params)
    second = conversation_search_page(owner, **params, cursor=first["next_cursor"])
    assert [r["conversation"]["id"] for r in first["data"] + second["data"]] == [a.id, b.id]
    assert second["next_cursor"] is None
    for changed in [{"session_id": "other"}, {"query": "different"}, {"archived": False}, {"sort": "updated"}]:
        with pytest.raises(ChatApiServiceError, match="different session or query"):
            conversation_search_page(owner, **{**params, **changed}, cursor=first["next_cursor"])


@pytest.mark.parametrize("selected_project,expected_names", [
    ("", {"detached"}), ("old-project", {"assigned", "legacy"}),
])
def test_archived_body_search_preserves_explicit_project_removal_with_execution_workspace(
    tmp_path, monkeypatch, selected_project, expected_names,
):
    workspace = tmp_path / "old-project"
    workspace.mkdir()
    repo = ConversationRepository(tmp_path / "conversations")
    records = {name: conversation(repo, f"{name.title()} task", ["needle exists only in the real message body"],
        archived=True, root=str(workspace)) for name in ("detached", "assigned", "legacy")}
    repo.set_conversation_project(records["detached"].id, str(workspace))
    repo.set_conversation_project(records["detached"].id, "")
    repo.set_conversation_project(records["assigned"].id, str(workspace))
    cold = ConversationRepository(tmp_path / "conversations")
    scanned = []
    find = cold.find_transcript_match

    def find_selected(conversation_id, pattern):
        scanned.append(conversation_id)
        return find(conversation_id, pattern)

    monkeypatch.setattr(cold, "find_transcript_match", find_selected)
    owner = session(cold)
    monkeypatch.setattr(_state.ws_manager, "get_session", lambda session_id: owner if session_id == "original-owner" else None)
    app = FastAPI()
    app.include_router(router)
    with TestClient(app) as client:
        response = client.get("/api/conversations/search", params={"session_id": "original-owner",
            "query": "needle", "archived": True, "project": str(workspace) if selected_project else ""})

    assert response.status_code == 200
    page = response.json()
    expected_ids = {records[name].id for name in expected_names}
    assert {result["conversation"]["id"] for result in page["data"]} == set(scanned) == expected_ids
    assert page["next_cursor"] is None
    memberships = {records["detached"].id: "", records["assigned"].id: str(workspace), records["legacy"].id: None}
    for result in page["data"]:
        assert result["message_id"] == "m0" and "needle" in result["snippet"]
        assert result["conversation"]["workspace_root"] == result["conversation"]["execution_cwd"] == str(workspace)
        assert result["conversation"]["project_id"] == memberships[result["conversation"]["id"]]
    detached = cold.get_conversation_summary(records["detached"].id)
    assert detached.project_id == "" and detached.workspace_root == detached.execution_cwd == str(workspace)


@pytest.mark.parametrize("position", [0, 997])
def test_cold_compressed_long_transcript_uses_one_forward_stream_and_stops_at_first_match(tmp_path, monkeypatch, position):
    repo = ConversationRepository(tmp_path)
    texts = ["ordinary text " * 30 for _ in range(1000)]
    texts[position] = "needle in this message"
    record = conversation(repo, "Long history", texts)
    manifest = repo._read_manifest(record.id)
    path = repo._generation_paths(record.id, manifest["current_generation"])[1]
    assert repo.compress_history_file(path, cutoff_ns=time.time_ns() + 1_000_000_000)
    cold = ConversationRepository(tmp_path)
    monkeypatch.setattr(cold, "_load_record", lambda *_: pytest.fail("search must use the public index, not inflate the provider checkpoint"))
    opens, reads = [], []
    original_open = transcript_index.open_history_binary
    original_read = transcript_index._read_indexed_message

    @contextmanager
    def opened(target):
        opens.append(target)
        with original_open(target) as stream:
            yield stream

    def read(stream, row):
        reads.append(row[0])
        return original_read(stream, row)

    monkeypatch.setattr(transcript_index, "open_history_binary", opened)
    monkeypatch.setattr(transcript_index, "_read_indexed_message", read)
    result = cold.find_transcript_match(record.id, re.compile("needle", re.I))
    assert result["message_id"] == f"m{position}"
    assert opens == [path]
    assert len(reads) == position + 1


def test_search_uses_current_partial_replacement_and_user_display_text(tmp_path):
    repo = ConversationRepository(tmp_path)
    record = repo.create_conversation(title="Projection", memory_mode="disabled", transcript=[
        {"id": "question", "role": "user", "content": "hidden-provider-prefix", "display_content": "visible question"},
        {"id": "answer", "role": "assistant", "content": "old answer"}])
    assert repo.search_body_candidate_ids_fts("old answer") == {record.id}
    base = repo.get_projection_context(record.id)
    repo.commit_turn_projection(record.id, assistant_message={"id": "answer", "role": "assistant", "content": "latest needle",
        "blocks": [{"type": "text", "content": "latest needle", "source": "model_final"}]},
        context_delta=context_snapshot_delta(base[1], {"history": []}), expected_revision=base[0], partial=True, return_record=False)
    cold = ConversationRepository(tmp_path)
    assert cold.search_body_candidate_ids_fts("latest needle") == {record.id}
    assert cold.search_body_candidate_ids_fts("old answer") == set()
    assert cold.search_body_candidate_ids_fts("hidden-provider-prefix") == set()
    assert cold.find_transcript_match(record.id, re.compile("needle"))["message_id"] == "answer"
    assert cold.find_transcript_match(record.id, re.compile("hidden-provider-prefix")) is None
    assert cold.find_transcript_match(record.id, re.compile("visible question"))["message_id"] == "question"


def test_non_matching_scan_is_bounded_and_cursor_advances_before_later_match():
    summaries = [ConversationSummary(id=f"conv_{i:06}", title=str(i), created_at="2026-10-01", updated_at=f"{999-i:04}") for i in range(120)]
    scanned = []

    def find(cid, _):
        scanned.append(cid)
        return {"message_id": "old", "snippet": "needle"} if cid == summaries[103].id else None

    repo = SimpleNamespace(list_conversations_with_revision=lambda **_: ("store", 1, summaries), find_transcript_match=find)
    owner = session(repo)
    first = conversation_search_page(owner, session_id="owner", query="needle", limit=1)
    assert first["data"] == [] and first["next_cursor"]
    assert len(scanned) == 50
    second = conversation_search_page(owner, session_id="owner", query="needle", limit=1, cursor=first["next_cursor"])
    assert second["data"] == [] and len(scanned) == 100
    third = conversation_search_page(owner, session_id="owner", query="needle", limit=1, cursor=second["next_cursor"])
    assert third["data"][0]["conversation"]["id"] == summaries[103].id
    assert len(scanned) == 104


@pytest.mark.asyncio
async def test_search_occurrences_unicode_utf16_ranges_query_bound_cursor_and_markdown_projection():
    """Regressions for AUDIT261205-SVC-005, SVC-006, and SVC-007 across REST and AppServer."""
    from backend.app_server.protocol import INVALID_PARAMS, JsonRpcError
    from backend.app_server.service import AppServerService
    from backend.services.conversation_search_service import conversation_search_occurrences_page

    record = ConversationRecord(id="audit-thread", title="Search occurrences")
    repository = SimpleNamespace(get_conversation=lambda cid: record if cid == "audit-thread" else None)
    owner = SimpleNamespace(conversation_repo=repository)
    rpc_service = SimpleNamespace(repository=repository, _active_turn_ids_for=lambda _: ())

    async def query(endpoint: str, term: str, *, limit: int = 50, cursor: str | None = None, case_sensitive: bool = False):
        if endpoint == "rest":
            return conversation_search_occurrences_page(
                owner,
                conversation_id="audit-thread",
                query=term,
                case_sensitive=case_sensitive,
                limit=limit,
                cursor=cursor or "",
            )
        params: dict[str, object] = {
            "threadId": "audit-thread",
            "searchTerm": term,
            "limit": limit,
            "caseSensitive": case_sensitive,
        }
        if cursor is not None:
            params["cursor"] = cursor
        return await AppServerService.handle_thread_search_occurrences(rpc_service, params, None)

    def slice_utf16(snippet: str, span: dict[str, int]) -> str:
        encoded = snippet.encode("utf-16-le")
        return encoded[2 * span["start"] : 2 * span["end"]].decode("utf-16-le")

    for endpoint in ("rest", "rpc"):
        # SVC-005: Non-BMP surrogate pairs & Unicode case-expansion (`İ` -> `i\u0307`) produce exact UTF-16 ranges.
        for text, needle, expected_range, expected_slice in (
            ("😀 target", "target", {"start": 3, "end": 9}, "target"),
            ("İ target", "target", {"start": 2, "end": 8}, "target"),
            ("😀 target", "😀", {"start": 0, "end": 2}, "😀"),
            ("😀" * 60 + " İ " + "Target" + " tail" * 40, "target", None, "Target"),
        ):
            record.transcript = [{"id": "user-1", "turn_id": "turn-1", "role": "user", "content": text}]
            res = await query(endpoint, needle)
            assert len(res["data"]) == 1
            hit = res["data"][0]
            if expected_range is not None:
                assert hit["snippetMatchRange"] == expected_range
            assert slice_utf16(hit["snippet"], hit["snippetMatchRange"]) == expected_slice

        # SVC-006: Cursor is bound to query + caseSensitive; reusing on another query is rejected.
        record.transcript = [{"id": "user-1", "turn_id": "turn-1", "role": "user", "content": "alpha beta alpha beta"}]
        alpha_page1 = await query(endpoint, "alpha", limit=1)
        assert len(alpha_page1["data"]) == 1 and alpha_page1["nextCursor"]
        alpha_page2 = await query(endpoint, "alpha", limit=1, cursor=alpha_page1["nextCursor"])
        assert len(alpha_page2["data"]) == 1 and alpha_page2["nextCursor"] is None
        assert alpha_page1["data"][0]["snippetMatchRange"] == {"start": 0, "end": 5}
        assert alpha_page2["data"][0]["snippetMatchRange"] == {"start": 11, "end": 16}

        if endpoint == "rest":
            with pytest.raises(ChatApiServiceError) as exc_info:
                await query(endpoint, "beta", limit=1, cursor=alpha_page1["nextCursor"])
            assert exc_info.value.status_code == 400
            with pytest.raises(ChatApiServiceError) as exc_info:
                await query(endpoint, "alpha", limit=1, cursor=alpha_page1["nextCursor"], case_sensitive=True)
            assert exc_info.value.status_code == 400
        else:
            with pytest.raises(JsonRpcError) as exc_info:
                await query(endpoint, "beta", limit=1, cursor=alpha_page1["nextCursor"])
            assert exc_info.value.code == INVALID_PARAMS
            with pytest.raises(JsonRpcError) as exc_info:
                await query(endpoint, "alpha", limit=1, cursor=alpha_page1["nextCursor"], case_sensitive=True)
            assert exc_info.value.code == INVALID_PARAMS

        # SVC-007: Visible Markdown projection matches across inline formatting and excludes hidden link/image URLs.
        record.transcript = [
            {"id": "user-1", "turn_id": "turn-1", "role": "user", "content": "Find the reply"},
            {
                "id": "assistant-1",
                "turn_id": "turn-1",
                "role": "assistant",
                "terminal_status": "completed",
                "content": (
                    "Hello **world**. _Italic_ ~~strike~~ `code_span` "
                    "[Link **text**](https://fixture.invalid/hidden-token \"hidden-title\") "
                    "![Chart alt](https://fixture.invalid/hidden-img.png)\n\n"
                    "[RefLink][r1]\n\n[r1]: https://fixture.invalid/hidden-ref"
                ),
            },
        ]
        visible_phrase = await query(endpoint, "Hello world")
        assert len(visible_phrase["data"]) == 1
        assert slice_utf16(
            visible_phrase["data"][0]["snippet"],
            visible_phrase["data"][0]["snippetMatchRange"],
        ) == "Hello world"

        cross_inline = await query(endpoint, "Italic strike code_span Link text")
        assert len(cross_inline["data"]) == 1
        assert slice_utf16(
            cross_inline["data"][0]["snippet"],
            cross_inline["data"][0]["snippetMatchRange"],
        ) == "Italic strike code_span Link text"

        alt_hit = await query(endpoint, "Chart alt")
        assert len(alt_hit["data"]) == 1

        ref_hit = await query(endpoint, "RefLink")
        assert len(ref_hit["data"]) == 1

        for hidden in ("hidden-token", "hidden-title", "hidden-img", "hidden-ref", "fixture.invalid"):
            assert (await query(endpoint, hidden))["data"] == []
