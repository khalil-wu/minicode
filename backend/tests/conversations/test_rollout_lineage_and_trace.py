"""Comprehensive tests for AUDIT261204-W11CRT-11:
- `thread-store` copy-on-write shallow fork `rollout_lineage` (pointer write, read merge,
  cycle detection, cutoff validation, compressed-root materialization, ancestor-delete guard)
- `rollout-trace` (`CODEX_ROLLOUT_TRACE_ROOT` / `MINICODE_ROLLOUT_TRACE_ROOT` local `trace.jsonl`
  bundle writer & deterministic `replay_bundle()` reducer)
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import time
from pathlib import Path

import pytest

from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService
from backend.conversations.compression import compress_history_file, compressed_history_path
from backend.conversations.repository import (
    ConversationRepository,
    LineageReferentsExistError,
)
from backend.conversations.rollout_lineage import RolloutLineageError
from backend.rollout_trace import (
    CODEX_ROLLOUT_TRACE_ROOT_ENV,
    CodeCellRuntimeStatus,
    ExecutionStatus,
    MINICODE_ROLLOUT_TRACE_ROOT_ENV,
    REDUCED_STATE_FILE_NAME,
    RawPayloadKind,
    RolloutStatus,
    RolloutTraceError,
    ThreadStartedTraceMetadata,
    ThreadTraceContext,
    TraceWriter,
    read_reduced_state,
    replay_bundle,
)


def _seed_messages(count: int, prefix: str = "msg") -> list[dict]:
    msgs = []
    for idx in range(count):
        role = "user" if idx % 2 == 0 else "assistant"
        msgs.append(
            {
                "id": f"{prefix}_{idx}",
                "role": role,
                "content": f"{prefix} content #{idx} " + ("x" * 120),
                "turn_id": f"turn_{idx // 2}",
            }
        )
    return msgs


# ── Part A: rollout_lineage copy-on-write shallow fork ──


def test_shallow_fork_writes_zero_delta_on_disk_and_merges_multilevel_chain(tmp_path: Path) -> None:
    repo = ConversationRepository(tmp_path / "convs")
    parent_msgs = _seed_messages(20, "parent")
    parent_history = [{"role": "user", "content": f"hist-{i}"} for i in range(10)]
    parent = repo.create_conversation(
        title="Root Long Thread",
        transcript=parent_msgs,
        context_snapshot={"history": parent_history, "plan_mode": "off"},
    )

    # Level 1 shallow fork: child disk transcript must be empty (0 bytes) while logical read has all 20 messages.
    child = repo.clone_conversation(parent.id, title="Child Fork", shallow=True)
    assert child is not None
    assert child.history_base is not None
    assert child.history_base["thread_id"] == parent.id
    assert child.history_base["end_ordinal_exclusive"] == 20
    assert child.history_base["snapshot_history_count"] == 10

    _, child_trans_path, child_snap_path = repo._generation_paths(child.id, child.revision)
    assert child_trans_path.stat().st_size == 0
    child_snap_raw = json.loads(child_snap_path.read_text(encoding="utf-8"))
    assert child_snap_raw["history"] == []
    assert child_snap_raw["_lineage_history_delta"] == []

    # Append 2 delta messages to child -> only delta written to child disk file.
    repo.append_transcript_message(child.id, {"id": "child_0", "role": "user", "content": "child delta 0", "turn_id": "t_c0"})
    repo.append_transcript_message(child.id, {"id": "child_1", "role": "assistant", "content": "child delta 1", "turn_id": "t_c0"})
    reloaded_child = ConversationRepository(tmp_path / "convs").get_conversation(child.id)
    assert reloaded_child is not None
    assert len(reloaded_child.transcript) == 22
    assert reloaded_child.transcript[0]["id"] == "parent_0"
    assert reloaded_child.transcript[19]["id"] == "parent_19"
    assert [m["id"] for m in reloaded_child.transcript[20:]] == ["child_0", "child_1"]
    assert len(reloaded_child.context_snapshot["history"]) == 10

    # Parent continues mutating AFTER fork -> child prefix remains isolated via pinned immutable source_generation.
    repo.append_transcript_message(parent.id, {"id": "parent_20", "role": "user", "content": "parent later", "turn_id": "t_p10"})
    reloaded_child_after_parent_write = ConversationRepository(tmp_path / "convs").get_conversation(child.id)
    assert len(reloaded_child_after_parent_write.transcript) == 22
    assert all(m["id"] != "parent_20" for m in reloaded_child_after_parent_write.transcript)

    # Level 2 shallow fork (grandchild from child).
    grandchild = repo.clone_conversation(child.id, title="Grandchild Fork", shallow=True)
    assert grandchild is not None
    assert grandchild.history_base is not None
    assert grandchild.history_base["thread_id"] == child.id
    assert grandchild.history_base["end_ordinal_exclusive"] == 22
    repo.append_transcript_message(grandchild.id, {"id": "gc_0", "role": "user", "content": "grandchild msg", "turn_id": "t_gc0"})

    cold = ConversationRepository(tmp_path / "convs")
    lineage = cold.resolve_rollout_lineage(grandchild.id)
    assert [seg.rollout_id for seg in lineage.segments] == [parent.id, child.id, grandchild.id]
    gc_loaded = cold.get_conversation(grandchild.id)
    assert len(gc_loaded.transcript) == 23
    assert gc_loaded.transcript[0]["id"] == "parent_0"
    assert gc_loaded.transcript[20]["id"] == "child_0"
    assert gc_loaded.transcript[22]["id"] == "gc_0"


def test_shallow_fork_pins_projected_messages_and_context_at_fork_time(tmp_path: Path) -> None:
    store = tmp_path / "convs"
    repo = ConversationRepository(store)
    parent = repo.create_conversation(title="Projected root")
    user, answer = _seed_messages(2, "first")
    repo.append_transcript_message(parent.id, user)
    repo.commit_turn_projection(
        parent.id, assistant_message=answer,
        context_snapshot={"history": [{"role": "user", "content": "first context"}]},
    )
    before = repo.get_conversation(parent.id)
    assert repo._read_manifest(parent.id)["projection_log"]
    child = repo.clone_conversation(parent.id, shallow=True)
    pinned = child.history_base["source_generation"]
    after = repo.get_conversation(parent.id)
    assert (after.content_revision, after.updated_at, after.read_state) == (
        before.content_revision, before.updated_at, before.read_state,
    )
    assert after.transcript == before.transcript
    assert after.context_snapshot == before.context_snapshot
    assert repo.clone_conversation(parent.id, shallow=True).history_base["source_generation"] == pinned

    # Replacing a message can change both transcript and context without changing either count.
    repo.commit_turn_projection(
        parent.id, assistant_message={**answer, "content": "updated answer"},
        context_snapshot={"history": [{"role": "user", "content": "updated context"}]},
    )
    latest = repo.get_conversation(parent.id)
    sibling = repo.clone_conversation(parent.id, shallow=True)
    assert sibling.history_base["source_generation"] != pinned
    assert latest.transcript != before.transcript
    assert latest.context_snapshot["history"] != before.context_snapshot["history"]
    cold = ConversationRepository(store)
    for fork, source in ((child, before), (sibling, latest)):
        restored = cold.get_conversation(fork.id)
        assert restored.transcript == source.transcript
        assert restored.context_snapshot["history"] == source.context_snapshot["history"]
        assert cold.transcript_path(fork.id).stat().st_size == 0


def test_shallow_fork_ancestor_deletion_guard_and_materialize_release(tmp_path: Path) -> None:
    repo = ConversationRepository(tmp_path / "convs")
    parent = repo.create_conversation(title="Ancestor", transcript=_seed_messages(4, "anc"))
    child = repo.clone_conversation(parent.id, title="Shallow Child", shallow=True)
    assert child is not None

    # Deleting parent while shallow child references it must be rejected.
    with pytest.raises(LineageReferentsExistError) as exc_info:
        repo.delete_conversation(parent.id)
    assert exc_info.value.ancestor_id == parent.id
    assert child.id in exc_info.value.referent_ids

    # Materializing the shallow child detaches `history_base` and writes full history on disk.
    materialized = repo.materialize_lineage(child.id)
    assert materialized is not None
    assert materialized.history_base is None
    assert len(materialized.transcript) == 4

    # Now ancestor deletion succeeds, and materialized child stays intact!
    assert repo.delete_conversation(parent.id) is True
    cold = ConversationRepository(tmp_path / "convs")
    loaded_child = cold.get_conversation(child.id)
    assert loaded_child is not None
    assert len(loaded_child.transcript) == 4
    assert loaded_child.transcript[0]["id"] == "anc_0"


def test_rollout_lineage_detects_cycles_and_cutoff_violations(tmp_path: Path) -> None:
    repo = ConversationRepository(tmp_path / "convs")
    a = repo.create_conversation(title="A", transcript=_seed_messages(2, "a"))
    b = repo.clone_conversation(a.id, title="B", shallow=True)
    assert b is not None

    # Inject a 2-cycle: point A's generation metadata back to B!
    a_meta_path, _, _ = repo._generation_paths(a.id, a.revision)
    a_meta = json.loads(a_meta_path.read_text(encoding="utf-8"))
    a_meta["history_base"] = {"thread_id": b.id, "end_ordinal_exclusive": 1}
    a_meta_path.write_text(json.dumps(a_meta), encoding="utf-8")

    cold = ConversationRepository(tmp_path / "convs")
    with pytest.raises(RolloutLineageError) as cycle_err:
        cold.resolve_rollout_lineage(b.id)
    assert cycle_err.value.code == "cycle_detected"

    with pytest.raises(RolloutLineageError) as get_cycle_err:
        cold.get_conversation(b.id)
    assert get_cycle_err.value.code == "cycle_detected"

    # Inject out-of-bounds cutoff on a fresh pair.
    c = repo.create_conversation(title="C", transcript=_seed_messages(2, "c"))
    d = repo.clone_conversation(c.id, title="D", shallow=True)
    assert d is not None
    d_meta_path, _, _ = repo._generation_paths(d.id, d.revision)
    d_meta = json.loads(d_meta_path.read_text(encoding="utf-8"))
    d_meta["history_base"]["end_ordinal_exclusive"] = 999
    d_meta_path.write_text(json.dumps(d_meta), encoding="utf-8")

    cold2 = ConversationRepository(tmp_path / "convs")
    with pytest.raises(RolloutLineageError) as cutoff_err:
        cold2.resolve_rollout_lineage(d.id)
    assert cutoff_err.value.code == "cutoff_exceeded"


def test_shallow_fork_materializes_compressed_standalone_root_for_reference(tmp_path: Path) -> None:
    repo = ConversationRepository(tmp_path / "convs")
    parent = repo.create_conversation(title="Cold Root", transcript=_seed_messages(6, "cold"))
    _, parent_trans_path, _ = repo._generation_paths(parent.id, parent.revision)
    assert compress_history_file(
        parent_trans_path,
        cutoff_ns=time.time_ns() + 10**9,
        publication_lock=contextlib.nullcontext(True),
    ) is True
    assert not parent_trans_path.exists()
    assert compressed_history_path(parent_trans_path).exists()

    # Shallow fork resolves parent with PLAIN_FOR_REFERENCE, materializing plain file for legacy readers.
    child = repo.clone_conversation(parent.id, title="Child of Cold Root", shallow=True)
    assert child is not None
    assert parent_trans_path.exists()
    loaded = ConversationRepository(tmp_path / "convs").get_conversation(child.id)
    assert loaded is not None and len(loaded.transcript) == 6


def test_app_server_handle_thread_fork_shallow_and_delete_protection(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    ws.mkdir()
    repo = ConversationRepository(tmp_path / "repos")
    parent = repo.create_conversation(
        title="RPC Root",
        workspace_root=str(ws),
        transcript=_seed_messages(6, "rpc"),
    )
    service = AppServerService(repository=repo, default_workspace=ws)

    class _DummySession:
        def __init__(self) -> None:
            self.notifications = []

        async def notify(self, method: str, params: dict) -> None:
            self.notifications.append((method, params))

    session = _DummySession()

    # Shallow fork via RPC `shallow=True` (and cutoff via `lastTurnId`).
    forked = asyncio.run(
        service.handle_thread_fork(
            {"threadId": parent.id, "shallow": True, "lastTurnId": "turn_1"},
            session,
        )
    )
    child_id = forked["thread"]["id"]
    assert forked["thread"]["historyBase"]["threadId"] == parent.id
    assert forked["thread"]["historyBase"]["endOrdinalExclusive"] == 4

    # Deleting parent via RPC while shallow fork exists must raise INVALID_REQUEST.
    with pytest.raises(JsonRpcError) as del_err:
        asyncio.run(service.handle_thread_delete({"threadId": parent.id}, session))
    assert del_err.value.code == INVALID_REQUEST

    # Deleting child first allows deleting parent cleanly.
    asyncio.run(service.handle_thread_delete({"threadId": child_id}, session))
    asyncio.run(service.handle_thread_delete({"threadId": parent.id}, session))


# ── Part B: rollout-trace local trace.jsonl & deterministic replay_bundle() ──


def test_rollout_trace_env_activation_full_lifecycle_and_deterministic_replay(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv(MINICODE_ROLLOUT_TRACE_ROOT_ENV, raising=False)
    monkeypatch.delenv(CODEX_ROLLOUT_TRACE_ROOT_ENV, raising=False)
    disabled = ThreadTraceContext.start_root(ThreadStartedTraceMetadata(thread_id="t-disabled"))
    assert disabled.is_enabled is False

    # Activate via Codex-compatible CODEX_ROLLOUT_TRACE_ROOT.
    trace_root = tmp_path / "traces"
    monkeypatch.setenv(CODEX_ROLLOUT_TRACE_ROOT_ENV, str(trace_root))
    root = ThreadTraceContext.start_root(
        ThreadStartedTraceMetadata(
            thread_id="thread-root",
            agent_path="/root",
            model="gpt-5.6",
            provider_name="openai",
        ),
        trace_id="trace-deterministic-1",
        rollout_id="rollout-1",
    )
    assert root.is_enabled is True
    assert root.bundle_dir is not None

    # Turn 1: inference + out-of-order code cell + nested MCP tool + terminal exec/write_stdin + compaction + child thread.
    root.record_turn_started("turn-1")
    inf = root.inference_context("turn-1").start_attempt(
        inference_call_id="inf-1",
        model="gpt-5.6",
        provider_name="openai",
        request_payload={
            "model": "gpt-5.6",
            "input": [{"id": "msg_u1", "type": "message", "role": "user", "content": "inspect repo"}],
        },
    )
    root.record_history_item_accepted("msg_u1", codex_turn_id="turn-1")

    # Start code cell BEFORE inference completion delivers its custom_tool_call item (out-of-order queue!).
    cells = root.code_cell_context("turn-1")
    cells.record_started(runtime_cell_id="rt-cell-1", model_visible_call_id="call_exec_1", source_js="console.log(1)")
    cells.record_initial_response(
        runtime_cell_id="rt-cell-1",
        status=CodeCellRuntimeStatus.YIELDED,
        response_payload={"stdout": "partial"},
    )

    # Complete inference with the custom_tool_call item that unlocks the queued code cell.
    inf.record_completed(
        response_id="resp-1",
        upstream_request_id="x-req-1",
        response_payload={
            "response_id": "resp-1",
            "usage": {"input_tokens": 120, "output_tokens": 45},
            "output_items": [
                {
                    "id": "item_exec_call",
                    "type": "custom_tool_call",
                    "call_id": "call_exec_1",
                    "name": "exec",
                    "input": "console.log(1)",
                }
            ],
        },
    )
    root.record_history_item_accepted("item_exec_call", codex_turn_id="turn-1")

    # Outer exec tool dispatch + nested MCP tool call + terminal exec & write_stdin.
    tools = root.tool_dispatch_context("turn-1")
    tools.record_started(
        tool_call_id="tc-outer-exec",
        model_visible_call_id="call_exec_1",
        kind={"type": "other", "name": "exec"},
        summary={"type": "generic", "label": "exec"},
        invocation_payload={"source": "console.log(1)"},
    )
    tools.record_started(
        tool_call_id="tc-nested-mcp",
        requester={"type": "code_cell", "runtime_cell_id": "rt-cell-1"},
        code_mode_runtime_tool_id="cm-tool-1",
        kind={"type": "mcp", "server": "docs", "tool": "search"},
        summary={"type": "generic", "label": "docs.search"},
        invocation_payload={"query": "lineage"},
    )
    mcp_corr = tools.assign_mcp_correlation("tc-nested-mcp", mcp_call_id="mcp-uuid-42")
    assert mcp_corr.mcp_call_id == "mcp-uuid-42"
    tools.record_ended(tool_call_id="tc-nested-mcp", status=ExecutionStatus.COMPLETED, result_payload={"hits": 3})

    tools.record_started(
        tool_call_id="tc-term-exec",
        kind={"type": "exec_command"},
        summary={"type": "generic", "label": "exec_command"},
        invocation_payload={"cmd": "cat", "cwd": "/repo"},
    )
    tools.record_runtime_started(
        tool_call_id="tc-term-exec",
        kind={"type": "exec_command"},
        runtime_payload={"process_id": "proc-7"},
    )
    tools.record_started(
        tool_call_id="tc-term-stdin",
        kind={"type": "write_stdin"},
        summary={"type": "generic", "label": "write_stdin"},
        invocation_payload={"chars": "hello\n"},
    )
    root.record_stdin_target("turn-1", "tc-term-stdin", "tc-term-exec")
    tools.record_runtime_ended(
        tool_call_id="tc-term-exec",
        status=ExecutionStatus.COMPLETED,
        runtime_payload={"exit_code": 0, "stdout": "hello\n", "stderr": ""},
    )
    tools.record_ended(tool_call_id="tc-term-stdin", status=ExecutionStatus.COMPLETED)
    tools.record_ended(tool_call_id="tc-term-exec", status=ExecutionStatus.COMPLETED)
    cells.record_ended(runtime_cell_id="rt-cell-1", status=CodeCellRuntimeStatus.COMPLETED, response_payload={"ok": True})
    tools.record_ended(tool_call_id="tc-outer-exec", status=ExecutionStatus.COMPLETED)

    # Remote compaction request + checkpoint install.
    comp = root.compaction_context("turn-1", compaction_id="cmp-1")
    comp_req = comp.start_request(
        compaction_request_id="cmp-req-1",
        model="gpt-5.6",
        provider_name="openai",
        request_payload={"input": [{"type": "message", "role": "user", "content": "inspect repo"}]},
    )
    comp_req.record_completed({"summary": "compacted summary"})
    comp.record_installed(
        {
            "input_items": [{"id": "msg_u1", "type": "message", "role": "user", "content": "inspect repo"}],
            "replacement_items": [{"id": "cmp_sum_1", "type": "message", "role": "assistant", "content": "summary"}],
        }
    )

    # Spawn child thread sharing the same bundle + resume + agent_result edge.
    child = root.start_child_thread_trace(
        ThreadStartedTraceMetadata(
            thread_id="thread-child",
            agent_path="/root/worker",
            agent_role="worker",
            session_source={"thread_spawn": {"parent_thread_id": "thread-root", "task_name": "worker"}},
        )
    )
    child.record_turn_started("child-turn-1")
    child.record_turn_ended("child-turn-1", ExecutionStatus.COMPLETED)
    child.record_ended(RolloutStatus.COMPLETED)
    resumed = root.resume_child_thread_trace("thread-child")
    resumed.record_ended(RolloutStatus.COMPLETED)
    root.record_agent_result(
        edge_id="edge-result-1",
        child_thread_id="thread-child",
        child_codex_turn_id="child-turn-1",
        parent_thread_id="thread-root",
        message="worker finished",
        carried_payload={"status": "done"},
    )

    root.record_turn_ended("turn-1", ExecutionStatus.COMPLETED)
    root.record_ended(RolloutStatus.COMPLETED)
    root.close()

    # Deterministic replay twice -> byte-for-byte identical output + state.json cache.
    replayed_1 = replay_bundle(root.bundle_dir, write_state_cache=True)
    replayed_2 = replay_bundle(root.bundle_dir)
    assert json.dumps(replayed_1.to_dict(), sort_keys=True) == json.dumps(replayed_2.to_dict(), sort_keys=True)
    assert (root.bundle_dir / REDUCED_STATE_FILE_NAME).exists()
    cached_state = read_reduced_state(root.bundle_dir)
    assert cached_state == replayed_1.to_dict()

    assert replayed_1.recording_complete is True
    assert replayed_1.status is RolloutStatus.COMPLETED
    assert replayed_1.root_thread_id == "thread-root"
    assert set(replayed_1.threads.keys()) == {"thread-root", "thread-child"}
    assert replayed_1.threads["thread-child"].origin["type"] == "spawned"
    assert replayed_1.inference_calls["inf-1"].response_id == "resp-1"
    assert replayed_1.inference_calls["inf-1"].usage == {"input_tokens": 120, "output_tokens": 45}
    assert replayed_1.code_cells["code_cell:call_exec_1"].runtime_status is CodeCellRuntimeStatus.COMPLETED
    assert replayed_1.code_cells["code_cell:call_exec_1"].nested_tool_call_ids == ["tc-nested-mcp"]
    assert replayed_1.tool_calls["tc-outer-exec"].started_code_cell_id == "code_cell:call_exec_1"
    assert replayed_1.tool_calls["tc-nested-mcp"].mcp_call_id == "mcp-uuid-42"
    assert "terminal:proc-7" in replayed_1.terminal_sessions
    assert len(replayed_1.terminal_sessions["terminal:proc-7"].operation_ids) == 2
    assert "cmp-1" in replayed_1.compactions
    assert replayed_1.compactions["cmp-1"].request_ids == ["cmp-req-1"]
    assert "edge-result-1" in replayed_1.interaction_edges


def test_rollout_trace_integrity_checks_and_writer_failure_latch(tmp_path: Path) -> None:
    # 1) Missing/reordered seq & trailing event after recording_completed must fail replay.
    bundle = tmp_path / "bad-seq"
    writer = TraceWriter.create(bundle, trace_id="t1", rollout_id="r1", root_thread_id="root")
    writer.append({"type": "rollout_started", "trace_id": "t1", "root_thread_id": "root"})
    writer.close()

    # Appending after recording_completed triggers error on replay.
    log_path = bundle / "trace.jsonl"
    lines = log_path.read_text(encoding="utf-8").splitlines()
    extra = json.loads(lines[0])
    extra["seq"] = 3
    log_path.write_text("\n".join([*lines, json.dumps(extra)]) + "\n", encoding="utf-8")
    with pytest.raises(RolloutTraceError, match="after recording completed"):
        replay_bundle(bundle)

    # 2) Truncated recording_completed without trailing newline -> recording_complete stays False.
    bundle_partial = tmp_path / "partial"
    w2 = TraceWriter.create(bundle_partial, trace_id="t2", rollout_id="r2", root_thread_id="root")
    w2.append({"type": "rollout_started", "trace_id": "t2", "root_thread_id": "root"})
    w2.close()
    p_log = bundle_partial / "trace.jsonl"
    p_log.write_text(p_log.read_text(encoding="utf-8").rstrip("\n"), encoding="utf-8")
    partial = replay_bundle(bundle_partial)
    assert partial.recording_complete is False

    # 3) Missing referenced payload fails replay.
    bundle_missing = tmp_path / "missing-payload"
    w3 = TraceWriter.create(bundle_missing, trace_id="t3", rollout_id="r3", root_thread_id="root")
    ref = w3.write_json_payload(RawPayloadKind.PROTOCOL_EVENT, {"ok": True})
    w3.append({"type": "protocol_event_observed", "event_type": "ping", "event_payload": ref.to_dict()})
    w3.close()
    # Rename payload to simulate missing file without deleting any user files.
    (bundle_missing / ref.path).rename(bundle_missing / "payloads" / "moved.json")
    with pytest.raises(RolloutTraceError, match="missing referenced payload"):
        replay_bundle(bundle_missing)

    # 4) Writer I/O failure latches error and suppresses recording_completed on close().
    bundle_fail = tmp_path / "writer-fail"
    w4 = TraceWriter.create(bundle_fail, trace_id="t4", rollout_id="r4", root_thread_id="root")
    # Point payloads_dir to a non-existent nested path to trigger write failure cleanly without deleting files.
    w4._payloads_dir = bundle_fail / "nonexistent_dir" / "deep"
    with pytest.raises(RolloutTraceError):
        w4.write_json_payload(RawPayloadKind.PROTOCOL_EVENT, {"fail": True})
    with pytest.raises(RolloutTraceError):
        w4.check()
    w4.close()
    assert (bundle_fail / "trace.jsonl").read_text(encoding="utf-8") == ""
