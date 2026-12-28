"""Batch 4 parity tests for LSP reference classification, app-server RPC validation, and WS interrupt/control dispatch."""
from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.agent.message import AgentEvent, UserCommand
from backend.app_server import extended_handlers as eh
from backend.app_server.protocol import INVALID_PARAMS, JsonRpcError
from backend.app_server.service import AppServerService, _parse_mcp_status_list_params
from backend.conversations.repository import ConversationRepository
from backend.lsp.tsserver import classify_tsserver_reference_type, map_tsserver_references_to_lsp
from backend.ws.command_dispatcher import SessionCommandDispatcher
from backend.ws.handler import WebSocketSession
from backend.ws.handlers.misc import handle_interrupt_command
from backend.ws.turn_wait_state import TurnWaitState


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


class _FakeMcpManager:
    def __init__(self, names: list[str]) -> None:
        self._names = names

    def get_all_status(self) -> list[dict[str, Any]]:
        return [{"name": name, "status": "connected"} for name in self._names]

    def get_all_tools(self) -> dict[str, list[dict[str, Any]]]:
        return {name: [] for name in self._names}

    def get_server_config(self, _name: str) -> None:
        return None

    def get_client(self, _name: str) -> None:
        return None


def _make_bare_app_server(tmp_path: Path, *, mcp_names: list[str] | None = None) -> AppServerService:
    svc = AppServerService.__new__(AppServerService)
    svc.default_workspace = tmp_path
    svc.mcp_manager = _FakeMcpManager(mcp_names) if mcp_names is not None else None
    svc._exec_processes = {}
    svc._spawned_processes = {}
    svc._spawned_tasks = set()
    return svc


# ---------------------------------------------------------------------------
# 1. AUDIT261205-FE-010: tsserver reference classification
# ---------------------------------------------------------------------------

def test_tsserver_reference_classification_uses_semantic_flags_only(tmp_path: Path) -> None:
    sample = str(tmp_path / "app.ts")
    refs = [
        {
            "file": sample,
            "start": {"line": 1, "offset": 10},
            "end": {"line": 1, "offset": 13},
            "lineText": "function foo() { return foo(); }",
            "isDefinition": True,
            "isWriteAccess": True,
        },
        {
            "file": sample,
            "start": {"line": 2, "offset": 1},
            "end": {"line": 2, "offset": 4},
            "lineText": "foo();",
            "isWriteAccess": False,
        },
        {
            "file": sample,
            "start": {"line": 3, "offset": 1},
            "end": {"line": 3, "offset": 4},
            "lineText": "await foo(x);",
            "isWriteAccess": True,
        },
        {
            "file": sample,
            "start": {"line": 4, "offset": 1},
            "end": {"line": 4, "offset": 4},
            "lineText": "foo",
            "isWriteAccess": False,
            "referenceType": "call",
        },
        {
            "file": sample,
            "start": {"line": 5, "offset": 1},
            "end": {"line": 5, "offset": 4},
            "lineText": "foo()",
            "isDefinition": "yes",  # truthy non-bool must not be treated as True
            "isWriteAccess": 1,
        },
    ]

    assert [classify_tsserver_reference_type(r) for r in refs] == [
        "declaration",
        "read",
        "write",
        "call",
        "read",
    ]

    mapped = map_tsserver_references_to_lsp(refs, include_declaration=True)
    assert [loc["referenceType"] for loc in mapped] == [
        "declaration",
        "read",
        "write",
        "call",
        "read",
    ]
    assert mapped[1]["lineText"] == "foo();"

    without_decl = map_tsserver_references_to_lsp(refs, include_declaration=False)
    assert [loc["referenceType"] for loc in without_decl] == ["read", "write", "call", "read"]


# ---------------------------------------------------------------------------
# 2. mcpServerStatus/list limit=0 clamping (codex-rs mcp_processor.rs:550)
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_mcp_status_list_clamps_zero_limit_to_one(tmp_path: Path) -> None:
    _, _, start, limit = _parse_mcp_status_list_params({"limit": 0})
    assert (start, limit) == (0, 1)

    for bad_limit in (-1, True, False, "1", 1.5):
        with pytest.raises(JsonRpcError) as exc:
            _parse_mcp_status_list_params({"limit": bad_limit})
        assert exc.value.code == INVALID_PARAMS

    session = _DummySession()
    svc_two = _make_bare_app_server(tmp_path, mcp_names=["alpha", "beta"])
    page = await svc_two.handle_mcp_status_list({"limit": 0}, session)  # type: ignore[arg-type]
    assert [item["name"] for item in page["data"]] == ["alpha"]
    assert page["nextCursor"] == "1"

    svc_empty = _make_bare_app_server(tmp_path, mcp_names=[])
    empty_page = await svc_empty.handle_mcp_status_list({"limit": 0}, session)  # type: ignore[arg-type]
    assert empty_page == {"data": [], "nextCursor": None}


# ---------------------------------------------------------------------------
# 3. command/exec and process/spawn validation parity
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_command_exec_error_messages_match_codex_rs(tmp_path: Path) -> None:
    svc = _make_bare_app_server(tmp_path)
    session = _DummySession()

    cases = [
        (
            {"command": ["echo", "ok"], "outputBytesCap": 100, "disableOutputCap": True},
            "command/exec cannot set both outputBytesCap and disableOutputCap",
        ),
        (
            {"command": ["echo", "ok"], "timeoutMs": 100, "disableTimeout": True},
            "command/exec cannot set both timeoutMs and disableTimeout",
        ),
        (
            {"command": ["echo", "ok"], "tty": False, "size": {"rows": 24, "cols": 80}},
            "command/exec size requires tty: true",
        ),
    ]
    for params, expected_msg in cases:
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_command_exec(params, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_PARAMS
        assert exc.value.message == expected_msg


@pytest.mark.asyncio
async def test_process_spawn_accepts_zero_timeout_and_matches_codex_errors(tmp_path: Path) -> None:
    svc = _make_bare_app_server(tmp_path)
    session = _DummySession()

    with pytest.raises(JsonRpcError) as neg_exc:
        await svc.handle_process_spawn(
            {"command": ["echo", "ok"], "processHandle": "p-neg", "cwd": str(tmp_path), "timeoutMs": -5},
            session,  # type: ignore[arg-type]
        )
    assert neg_exc.value.code == INVALID_PARAMS
    assert neg_exc.value.message == "process/spawn timeoutMs must be non-negative, got -5"

    with pytest.raises(JsonRpcError) as size_exc:
        await svc.handle_process_spawn(
            {
                "command": ["echo", "ok"],
                "processHandle": "p-size",
                "cwd": str(tmp_path),
                "tty": False,
                "size": {"rows": 24, "cols": 80},
            },
            session,  # type: ignore[arg-type]
        )
    assert size_exc.value.code == INVALID_PARAMS
    assert size_exc.value.message == "process/spawn size requires tty: true"

    # timeoutMs=0 must pass validation (previously rejected with "positive integer").
    observed_timeouts: list[float | None] = []

    async def _fake_start(_entry, **_kw):
        return None

    async def _fake_collect(_entry, _session, **kw):
        observed_timeouts.append(kw.get("timeout_seconds"))
        return {
            "exitCode": 0,
            "stdout": "",
            "stdoutCapReached": False,
            "stderr": "",
            "stderrCapReached": False,
        }

    svc._start_managed_process = _fake_start  # type: ignore[method-assign]
    svc._collect_managed_process_output = _fake_collect  # type: ignore[method-assign]
    svc._close_exec_entry_fds = lambda _entry: None  # type: ignore[method-assign]

    res = await svc.handle_process_spawn(
        {"command": ["echo", "ok"], "processHandle": "p-zero", "cwd": str(tmp_path), "timeoutMs": 0},
        session,  # type: ignore[arg-type]
    )
    assert res == {}
    await asyncio.gather(*list(svc._spawned_tasks))
    assert observed_timeouts == [0.0]


# ---------------------------------------------------------------------------
# 4. project/list, threadSection/list, and attachment limit parity
# ---------------------------------------------------------------------------

class _FakeProjectStore:
    def __init__(self, paths: list[str]) -> None:
        self._items = [{"path": p, "last_opened": idx + 1} for idx, p in enumerate(paths)]

    def list(self) -> list[dict[str, Any]]:
        return list(self._items)


class _ExtendedHarness(eh.AppServerExtendedHandlersMixin):
    def __init__(self, tmp_path: Path, project_count: int = 105, section_count: int = 105) -> None:
        self.repository = ConversationRepository(tmp_path / "conversations")
        self._projects = _FakeProjectStore([str(tmp_path / f"proj-{i:03d}") for i in range(project_count)])
        self._meta: dict[str, Any] = {"order": [], "entries": {}}
        self._sections = [
            {"id": f"sec-{i:03d}", "name": f"Section {i:03d}", "appearance": None}
            for i in range(section_count)
        ]
        # Patch thread_sections.list on the repository for isolated list pagination testing.
        self.repository.thread_sections.list = lambda: list(self._sections)  # type: ignore[method-assign]

    def _project_store(self) -> _FakeProjectStore:
        return self._projects

    def _load_project_meta(self) -> dict[str, Any]:
        return self._meta

    def _save_project_meta(self, meta: dict[str, Any]) -> None:
        self._meta = meta

    def _prune_project_meta(self, _meta: dict[str, Any], _projects: list[dict[str, Any]]) -> bool:
        return False

    def _ensure_project_meta_entry(
        self,
        proj: dict[str, Any],
        _meta: dict[str, Any],
    ) -> tuple[str, dict[str, Any], bool]:
        pid = Path(proj["path"]).name
        return pid, {"lastOpenedMs": proj["last_opened"]}, False

    def _serialize_project(self, pid: str, proj: dict[str, Any], rec: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": pid,
            "name": pid,
            "path": proj["path"],
            "lastOpenedMs": rec["lastOpenedMs"],
        }

    def _serialize_thread_section(self, item: dict[str, Any]) -> dict[str, Any]:
        return dict(item)


@pytest.mark.asyncio
async def test_project_list_and_thread_section_list_match_codex_rs_bounds(tmp_path: Path) -> None:
    harness = _ExtendedHarness(tmp_path, project_count=105, section_count=105)
    session = _DummySession()

    # sortDirection without sortKey must fail with INVALID_PARAMS.
    with pytest.raises(JsonRpcError) as exc:
        await harness.handle_project_list({"sortDirection": "desc"}, session)  # type: ignore[arg-type]
    assert exc.value.code == INVALID_PARAMS
    assert exc.value.message == "sortDirection requires sortKey"

    # Non-string sortKey must fail cleanly.
    with pytest.raises(JsonRpcError) as sk_exc:
        await harness.handle_project_list({"sortKey": 123}, session)  # type: ignore[arg-type]
    assert sk_exc.value.code == INVALID_PARAMS

    # Invalid sortDirection type/value must fail cleanly.
    for bad_dir in (True, 1, "sideways"):
        with pytest.raises(JsonRpcError) as sd_exc:
            await harness.handle_project_list({"sortKey": "position", "sortDirection": bad_dir}, session)  # type: ignore[arg-type]
        assert sd_exc.value.code == INVALID_PARAMS

    # Default limit=25, clamp 0 -> 1, max limit=100.
    p_default = await harness.handle_project_list({}, session)  # type: ignore[arg-type]
    assert len(p_default["data"]) == 25
    assert p_default["nextCursor"] == "25"

    p_zero = await harness.handle_project_list({"limit": 0}, session)  # type: ignore[arg-type]
    assert len(p_zero["data"]) == 1
    assert p_zero["nextCursor"] == "1"

    p_max = await harness.handle_project_list({"limit": 200}, session)  # type: ignore[arg-type]
    assert len(p_max["data"]) == 100
    assert p_max["nextCursor"] == "100"

    # recencyAt defaults to desc ordering (highest lastOpenedMs first).
    p_recency = await harness.handle_project_list({"sortKey": "recencyAt", "limit": 2}, session)  # type: ignore[arg-type]
    assert [row["lastOpenedMs"] for row in p_recency["data"]] == [105, 104]

    # threadSection/list shares default=25, max=100, clamp 0 -> 1.
    s_default = await harness.handle_thread_section_list({}, session)  # type: ignore[arg-type]
    assert len(s_default["data"]) == 25
    assert s_default["nextCursor"] == "25"

    s_zero = await harness.handle_thread_section_list({"limit": 0}, session)  # type: ignore[arg-type]
    assert len(s_zero["data"]) == 1
    assert s_zero["nextCursor"] == "1"

    s_max = await harness.handle_thread_section_list({"limit": 200}, session)  # type: ignore[arg-type]
    assert len(s_max["data"]) == 100
    assert s_max["nextCursor"] == "100"

    # thread/attachment/list keeps rejecting limit=0 (thread_attachments.rs:194,273).
    with pytest.raises(JsonRpcError) as att_exc:
        eh._parse_page_limit(0, default=50, maximum=100)
    assert att_exc.value.code == INVALID_PARAMS


# ---------------------------------------------------------------------------
# 5. WS command dispatcher interrupt coalescing & OAuth owner checks
# ---------------------------------------------------------------------------

class _FakeRegistry:
    def __init__(self, handlers: dict[str, Any]) -> None:
        self._handlers = handlers

    async def dispatch(self, name: str, payload: dict[str, Any]) -> bool:
        handler = self._handlers.get(name)
        if handler is None:
            return False
        return bool(await handler(payload))


def _make_ws_session(tmp_path: Path) -> tuple[WebSocketSession, list[AgentEvent]]:
    events: list[AgentEvent] = []
    session = WebSocketSession.__new__(WebSocketSession)
    session.session_id = "w7-batch4"
    session.ws_manager = None
    session.conversation_runtime = SimpleNamespace(active_conversation_id="conv-1")
    session._extension_shutdown_requested = False
    session._conversation_streams = {
        "conv-1": {"turn_id": "turn-1", "message_id": "msg-1", "terminal_fenced": False},
    }
    session.turn_wait_state = TurnWaitState()
    receipt = asyncio.get_running_loop().create_future()
    session.run_manager = SimpleNamespace(
        run_task_ids={"conv-1": "task-1"},
        run_tasks={},
        durable_client_commands=None,
        context_for=lambda cid: SimpleNamespace(turn_terminal_receipt=receipt) if cid == "conv-1" else None,
        cancel_mcp_startup=lambda _cid: asyncio.sleep(0),
    )

    async def _send_event(event: AgentEvent) -> None:
        events.append(event)

    session.send_event = _send_event  # type: ignore[method-assign]
    session.command_registry = _FakeRegistry({
        "interrupt": lambda data: handle_interrupt_command(session, data, reply_to="interrupt"),
    })
    session.command_dispatcher = SessionCommandDispatcher(session, root_dir=tmp_path)
    return session, events


@pytest.mark.asyncio
async def test_late_interrupt_not_coalesced_after_turn_terminal_receipt_done(tmp_path: Path) -> None:
    session, _events = _make_ws_session(tmp_path)
    dispatcher = session.command_dispatcher
    key = ("conv-1", "turn-1", "msg-1", "task-1")
    existing_group = dispatcher._interrupt_groups.setdefault(key, dispatcher._interrupt_groups.get(key) or __import__("collections").deque())
    # Mark terminal receipt done before terminal_fenced flips.
    session.run_manager.context_for("conv-1").turn_terminal_receipt.set_result(None)

    late_cmd = UserCommand("interrupt", {
        "conversation_id": "conv-1",
        "turn_id": "turn-1",
        "message_id": "msg-1",
        "task_id": "task-1",
    })
    assert dispatcher._enqueue_scoped_interrupt(late_cmd, "stop-late", 1) is False
    assert len(existing_group) == 0


@pytest.mark.asyncio
async def test_provider_oauth_response_rejects_foreign_conversation_when_expected_empty(tmp_path: Path) -> None:
    session, events = _make_ws_session(tmp_path)
    fut = asyncio.get_running_loop().create_future()
    session.turn_wait_state.provider_oauth_pending["oauth-1"] = fut
    session.turn_wait_state.pending_approval_payloads["oauth-1"] = {
        "type": "control_request",
        "request_id": "oauth-1",
        "conversation_id": "",
    }

    await session.command_dispatcher._handle_control_response(UserCommand(
        type="control_response",
        data={
            "request_id": "oauth-1",
            "conversation_id": "conv-foreign",
            "response": {"subtype": "success", "response": {"answer": "code"}},
        },
    ))
    assert not fut.done()
    assert len(events) == 1
    assert events[0].type == "command.result"
    assert events[0].data["level"] == "error"


@pytest.mark.asyncio
async def test_stale_interrupt_dispatch_emits_only_error_result(tmp_path: Path) -> None:
    session, events = _make_ws_session(tmp_path)
    await session.command_dispatcher._handle_command_inner(UserCommand(
        type="interrupt",
        data={
            "conversation_id": "conv-1",
            "turn_id": "turn-stale",
        },
    ))
    assert len(events) == 1
    assert events[0].type == "command.result"
    assert events[0].data["level"] == "error"
    assert "expected active turn id turn-stale but found turn-1" in events[0].data["message"]
