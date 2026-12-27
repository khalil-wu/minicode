"""Batch 29 parity tests for handle_thread_search fallback reuse and fork_thread cleanup.

Upstream references:
- codex-rs/app-server/src/request_processors/thread_processor.rs:3036-3046
  (thread/search replaces empty stored modelProvider with fallback_provider)
- codex-rs/app-server/src/request_processors/thread_processor.rs:6791-6795
  (thread_from_stored_thread fallback_provider assignment)
- codex-rs/app-server/src/request_processors/thread_processor.rs:5310-5757
  (thread/fork does not store or copy composer threadReferences)
- codex-desktop-reference/readable/739301.37a39f26d6.js:8295,17078
  (threadReferences is composer/turn prompt-formatting & capability-check state)
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server import extended_handlers as eh
from backend.app_server.service import AppServerService
from backend.config import AppConfig, LLMSettings
from backend.conversations.models import ConversationRecord
from backend.conversations.repository import ConversationRepository
from backend.conversations.thread_resources import resource_reference
from backend.services.codex_app_tools_service import execute_codex_app_tool


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


def _isolate_settings_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    monkeypatch.setenv("MINICODE_CREDENTIALS_STORE", "file")
    monkeypatch.setenv("CODEX_CREDENTIALS_STORE", "file")


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    repo = ConversationRepository(tmp_path / "conversations")
    return AppServerService(repository=repo, default_workspace=ws)


# ---------------------------------------------------------------------------
# 1. handle_thread_search reuses self._resolve_fallback_provider()
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_handle_thread_search_delegates_to_service_resolve_fallback_provider(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    explicit_rec = svc.repository.create_conversation(
        title="explicitonly tok29exp",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection={"provider": "stored-custom", "model": "m-1"},
    )
    empty_a = svc.repository.create_conversation(
        title="emptyprovider tok29mix a",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection={},
    )
    empty_b = svc.repository.create_conversation(
        title="emptyprovider tok29mix b",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection={},
    )
    explicit_mix = svc.repository.create_conversation(
        title="explicitprovider tok29mix c",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection={"provider": "stored-other", "model": "m-2"},
    )

    # Confirm delegation goes through service.py's resolver, not extended_handlers' globals.
    monkeypatch.setattr("backend.app_server.service.get_active_provider_id", lambda _s: "anthropic")
    monkeypatch.setattr(
        "backend.app_server.extended_handlers.get_active_provider_id",
        lambda _s: (_ for _ in ()).throw(AssertionError("extended_handlers fallback should not run on AppServerService")),
    )

    calls = 0
    orig_resolve = svc._resolve_fallback_provider

    def _counting_resolve() -> str:
        nonlocal calls
        calls += 1
        return orig_resolve()

    monkeypatch.setattr(svc, "_resolve_fallback_provider", _counting_resolve)

    # Lazy: page with only explicit modelProvider does not invoke _resolve_fallback_provider.
    res_explicit = await svc.handle_thread_search({"searchTerm": "tok29exp"}, sess)
    assert [entry["thread"]["id"] for entry in res_explicit["data"]] == [explicit_rec.id]
    assert res_explicit["data"][0]["thread"]["modelProvider"] == "stored-custom"
    assert calls == 0

    # Mixed page invokes _resolve_fallback_provider exactly once and fills only empty rows.
    res_mix = await svc.handle_thread_search({"searchTerm": "tok29mix"}, sess)
    by_id = {entry["thread"]["id"]: entry["thread"] for entry in res_mix["data"]}
    assert by_id[empty_a.id]["modelProvider"] == "anthropic"
    assert by_id[empty_b.id]["modelProvider"] == "anthropic"
    assert by_id[explicit_mix.id]["modelProvider"] == "stored-other"
    assert calls == 1

    # Cascade parity with thread/list and thread/read when active provider id is empty.
    monkeypatch.setattr("backend.app_server.service.get_active_provider_id", lambda _s: "")
    monkeypatch.setattr(
        "backend.app_server.service.load_config",
        lambda **_kw: AppConfig(llm=LLMSettings(api_key="", provider="deepseek")),
    )
    res_cascade = await svc.handle_thread_search({"searchTerm": "tok29mix"}, sess)
    cascade_by_id = {entry["thread"]["id"]: entry["thread"] for entry in res_cascade["data"]}
    assert cascade_by_id[empty_a.id]["modelProvider"] == "deepseek"
    assert cascade_by_id[explicit_mix.id]["modelProvider"] == "stored-other"
    assert calls == 2

    await svc.shutdown()


@pytest.mark.asyncio
async def test_handle_thread_search_preserves_standalone_mixin_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    sess = _DummySession()

    hits = [
        {
            "summary": SimpleNamespace(
                id="standalone-empty",
                title="standalone search29 empty",
                summary="empty",
                archived=False,
                created_at=1_700_000_020,
                updated_at=1_700_000_020,
                model_selection={},
                execution_cwd=str(tmp_path),
                workspace_root=str(tmp_path),
            ),
            "preview": "empty",
            "snippet": "empty",
        },
        {
            "summary": SimpleNamespace(
                id="standalone-explicit",
                title="standalone search29 explicit",
                summary="explicit",
                archived=False,
                created_at=1_700_000_010,
                updated_at=1_700_000_010,
                model_selection={"provider": "gcp"},
                execution_cwd=str(tmp_path),
                workspace_root=str(tmp_path),
            ),
            "preview": "explicit",
            "snippet": "explicit",
        },
    ]

    class _StandaloneSearch(eh.AppServerExtendedHandlersMixin):
        def __init__(self, rows: list[dict[str, Any]]) -> None:
            self.default_workspace = tmp_path
            self.repository = SimpleNamespace(
                search_threads_fts=lambda _term, *, archived=False: [] if archived else list(rows)
            )

    load_calls = 0

    def _counting_load_config(**_kw: Any) -> AppConfig:
        nonlocal load_calls
        load_calls += 1
        return AppConfig(llm=LLMSettings(api_key="", provider="mistral"))

    monkeypatch.setattr("backend.app_server.extended_handlers.load_config", _counting_load_config)
    monkeypatch.setattr("backend.app_server.extended_handlers.get_active_provider_id", lambda _s: "")

    # Explicit-only standalone search stays lazy (never calls load_config).
    explicit_only = _StandaloneSearch([hits[1]])
    assert not hasattr(explicit_only, "_resolve_fallback_provider")
    res_explicit = await explicit_only.handle_thread_search({"searchTerm": "search29"}, sess)  # type: ignore[arg-type]
    assert res_explicit["data"][0]["thread"]["modelProvider"] == "gcp"
    assert load_calls == 0

    # Mixed standalone search falls back via extended_handlers globals once.
    mixed = _StandaloneSearch(hits)
    res_mixed = await mixed.handle_thread_search({"searchTerm": "search29"}, sess)  # type: ignore[arg-type]
    by_id = {entry["thread"]["id"]: entry["thread"] for entry in res_mixed["data"]}
    assert by_id["standalone-empty"]["modelProvider"] == "mistral"
    assert by_id["standalone-explicit"]["modelProvider"] == "gcp"
    assert load_calls == 1


# ---------------------------------------------------------------------------
# 2. fork_thread dead threadReferences cleanup & resource_references parity
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_fork_thread_preserves_resource_references_without_dead_metadata_copy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    repo = ConversationRepository(tmp_path / "conversations")

    source = repo.create_conversation(
        title="Source with attachment",
        workspace_root=str(ws),
        execution_cwd=str(ws),
    )
    assert not hasattr(source, "metadata")
    assert "metadata" not in ConversationRecord.__dataclass_fields__

    ref = resource_reference(
        "pull_request",
        "pull_request:https://github.com/org/repo/pull/42",
        {"url": "https://github.com/org/repo/pull/42", "number": 42},
    )
    repo._mutate_meta(source.id, lambda current: current.resource_references.append(ref))

    save_calls: list[str] = []
    orig_save = repo.save_conversation

    def _tracking_save(record: ConversationRecord, *args: Any, **kwargs: Any) -> ConversationRecord:
        save_calls.append(str(record.id))
        return orig_save(record, *args, **kwargs)

    monkeypatch.setattr(repo, "save_conversation", _tracking_save)

    result = await execute_codex_app_tool(
        "fork_thread",
        {"threadId": source.id, "title": "Forked with attachment"},
        repository=repo,
    )
    forked_id = result["threadId"]
    assert result["sourceThreadId"] == source.id
    # No redundant save_conversation after clone_conversation.
    assert save_calls == []

    reloaded = repo.get_conversation(forked_id)
    assert reloaded is not None
    assert not hasattr(reloaded, "metadata")
    assert len(reloaded.resource_references) == 1
    cloned_ref = reloaded.resource_references[0]
    assert cloned_ref["id"] != ref["id"]
    assert cloned_ref["attachment_type"] == "pull_request"
    assert cloned_ref["identity_key"] == "pull_request:https://github.com/org/repo/pull/42"
    assert cloned_ref["payload"] == {"url": "https://github.com/org/repo/pull/42", "number": 42}


@pytest.mark.asyncio
async def test_fork_thread_ignores_synthetic_metadata_thread_references(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    src = SimpleNamespace(
        id="conv_synthetic_src",
        execution_cwd=str(tmp_path),
        title="Synthetic",
        ephemeral=False,
        context_snapshot={},
        metadata={"threadReferences": [{"threadId": "conv_other", "hostId": "local"}]},
    )
    cloned = SimpleNamespace(
        id="conv_synthetic_dst",
        title="Synthetic (fork)",
        ephemeral=False,
        context_snapshot={},
        metadata={},
    )
    save_calls: list[Any] = []

    class _MockRepo:
        def get_conversation_summary(self, _tid: str) -> None:
            return None

        def get_conversation(self, tid: str) -> Any:
            return src if tid == src.id else cloned if tid == cloned.id else None

        def clone_conversation(
            self,
            _source_id: str,
            *,
            title: str = "",
            context_snapshot_override: dict[str, Any] | None = None,
            multi_agent_version_override: str | None = None,
            multi_agent_version_fallback: str | None = None,
        ) -> Any:
            assert title == "Synthetic (fork)"
            assert context_snapshot_override is None
            assert multi_agent_version_override is None
            assert multi_agent_version_fallback == "v1"
            return cloned

        def save_conversation(self, record: Any) -> Any:
            save_calls.append(record)
            return record

    result = await execute_codex_app_tool(
        "fork_thread",
        {"threadId": src.id},
        repository=_MockRepo(),
    )
    assert result["threadId"] == cloned.id
    assert cloned.metadata == {}
    assert save_calls == []
