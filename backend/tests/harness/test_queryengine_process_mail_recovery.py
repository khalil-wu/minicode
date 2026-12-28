"""Exercise the public QueryEngine across independent process lifetimes."""
from __future__ import annotations

import asyncio
from dataclasses import asdict
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

import pytest

from backend.agent.checkpoint import get_checkpoint_dir, load_latest_run_checkpoint
from backend.agent.context import ContextBuilder
from backend.agent.context_window import ContextWindowConfig
from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, AppConfig, PermissionSettings, TokenBudget
from backend.feature_flags import FeatureFlags
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.services.checkpoint_service import prepare_run_checkpoint_resume
from backend.tests.compaction.test_local_compaction_agent_inputs_chain import chat_receiver
from backend.tools.registry import ToolRegistry

CONVERSATION = "process-mail-recovery"
USER_INPUT = "ORIGINAL_ACTIVE_CALLER Keep the exact child evidence."
PENDING_BODY = "PENDING_AFTER_RESTART_🧪 Exact child evidence before ordinary sampling."
LATE_BODY = "ARRIVED_DURING_PRE_TURN_COMPACTION"
SAMPLED_BODY = "ALREADY_SAMPLED_BEFORE_RESTART"
SUMMARY = "FIXTURE_SUMMARY_WITHOUT_MAIL"


def _write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, default=str) + "\n")


def _metadata_receipt(metadata):
    return {key: metadata[key] for key in (
        "run_id", "turn_id", "conversation_id", "session_id", "minicode_session_id",
        "checkpoint_origin", "checkpoint_status", "checkpoint_error",
        "checkpoint_context_revision", "checkpoint_sequence", "checkpoint_schema_version",
        "_query_engine_recovery_prepared", "_query_engine_recovery_restored",
    ) if key in metadata}


def _delivery_receipt(state):
    return {key: state.prompt_context[key] for key in (
        "delivered_parent_notification_ids", "delivered_parent_notification_evidence",
    ) if key in state.prompt_context}


def _store_receipts(root, runtime, phase):
    receipt = root / phase / "durable"
    for session_id in ("warmup-session", "producer-session", "recovery-session"):
        for path in get_checkpoint_dir(session_id, runtime.state_root).glob("*.json"):
            _write(receipt / "checkpoint" / session_id / path.name, json.loads(path.read_text()))
    for path in (root / "runtime/parent_notifications").glob("*.json"):
        _write(receipt / "parent_notifications" / path.name, json.loads(path.read_text()))
    for path in (root / "runtime/swarm").glob("*.sqlite3"):
        destination = receipt / path.name
        destination.parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(path) as source, sqlite3.connect(destination) as target:
            source.backup(target)


async def _process(root: Path, phase: str):
    workspace = root / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    runtime = AgentRuntime(metrics_file=root / "runtime/metrics.jsonl",
        swarm_store_dir=root / "runtime/swarm", enable_lease_heartbeat=False)
    identity = {"pid": os.getpid(), "ppid": os.getppid(), "phase": phase,
        "runtime_instance_id": runtime._runtime_instance_id,
        "runtime_owner_token": runtime._runtime_owner_token,
        "process_start_identity": runtime._runtime_process_start_identity,
        "executable": sys.executable, "cwd": str(Path.cwd()),
        "state_root": str(runtime.state_root)}
    _write(root / phase / "process-start.json", identity)
    settings = AgentSettings(max_iterations=3)
    budget = TokenBudget(total=100_000, response_reserve=4096)
    all_events = []
    active_metadata = {}
    active_builder = None
    active_state = None

    async def observe_request(index, request):
        if phase == "live" and index == 1:
            complete_child(active_metadata["run_id"], "late-child", LATE_BODY)
        _write(root / phase / f"request-{index}-before-response.json", {
            **identity, "recorded_at_ns": time.time_ns(),
            "metadata": _metadata_receipt(active_metadata),
            "wire_metadata": request.get("metadata", {}),
            "snapshot": active_builder.export_snapshot(),
            "prompt_context": _delivery_receipt(active_state),
            "notifications": runtime.list_parent_notifications(conversation_id=CONVERSATION),
        })

    def complete_child(parent_id, child_id, content):
        child = runtime.start_subagent(subagent_id=child_id, parent_run_id=parent_id,
            agent_type="default", agent_path_segment=child_id,
            resume_config={"source_spawn_version": "v2"}, background=True)
        assert runtime.store_subagent_result(child_id, status="completed", content=content,
            agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch) is not None
        runtime.complete_subagent(child_id, agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch)

    try:
        async with chat_receiver(root / phase / "wire",
                response_text=SUMMARY if phase in {"producer", "live"} else "RESUMED_PROVIDER_FINAL",
                request_observer=observe_request) as (adapter, requests, errors):
            builder = ContextBuilder(llm=adapter, token_budget=budget, base_instructions="Process recovery fixture.")
            session = AgentSession(llm=adapter, tool_registry=ToolRegistry(),
                artifact_store=ArtifactStore(storage_dir=root / "artifacts"),
                permission_checker=PermissionChecker(PermissionSettings(), workspace),
                agent_settings=settings, token_budget=budget, context_builder=builder,
                user_shell={"name": "zsh", "path": "/bin/zsh"})
            state = AgentState(user_message=USER_INPUT, conversation_id=CONVERSATION)
            active_builder, active_state = builder, state
            run_context = RunContext(agent_runtime=runtime, multi_agent_version="v2",
                user_shell={"name": "zsh", "path": "/bin/zsh"},
                model_execution=ModelExecutionSnapshot.capture(AppConfig(llm=adapter._settings,
                    token_budget=budget, agent=settings, feature_flags=FeatureFlags({"token_budget": False}),
                    context_window_config=ContextWindowConfig(model_context_window=100_000,
                        model_auto_compact_token_limit=8_000)), adapter))

            async def submit(user_message, session_id, metadata, *, child=None, stop_at_compact=False, stop_at_start=False):
                owned_metadata = {}

                def observe_setup(**facts):
                    nonlocal owned_metadata, active_metadata
                    owned_metadata = facts["metadata"]
                    active_metadata = owned_metadata
                    if phase == "recovery-cancel":
                        # A lifecycle consumer cannot replace the frozen result
                        # of this query's successful checkpoint restoration.
                        owned_metadata["_query_engine_recovery_restored"] = False
                        owned_metadata["checkpoint_status"] = "saved"
                        owned_metadata["checkpoint_save_attempted"] = True
                    return None

                submission = QuerySubmission(user_message=user_message, session=session, state=state,
                    lifecycle_observer_factory=observe_setup,
                    runtime=AgentLoopSessionContext(workspace_root=workspace, session_id=session_id,
                        run_context=run_context, permission_context=PermissionContext(mode="bypass"),
                        metadata={"conversation_id": CONVERSATION, **metadata}))
                try:
                    async for event in QueryEngine().submit(submission):
                        all_events.append({"type": event.type, "data": event.data})
                        with (root / phase / "events.jsonl").open("a") as stream:
                            stream.write(json.dumps(all_events[-1], ensure_ascii=False, default=str) + "\n")
                        if event.type == "agent.run.started":
                            if child is not None:
                                complete_child(str(event.data["run_id"]), *child)
                            _write(root / phase / "at-run-start.json", {
                                "metadata": _metadata_receipt(owned_metadata), "snapshot": builder.export_snapshot(),
                                "prompt_context": _delivery_receipt(state),
                                "notifications": runtime.list_parent_notifications(conversation_id=CONVERSATION)})
                            if stop_at_start:
                                asyncio.current_task().cancel()
                        if stop_at_compact and event.type == "context_compacted":
                            _write(root / phase / "at-compaction.json", {
                                "snapshot": builder.export_snapshot(), "prompt_context": _delivery_receipt(state),
                                "metadata": _metadata_receipt(owned_metadata),
                                "notifications": runtime.list_parent_notifications(conversation_id=CONVERSATION)})
                            # Deliver cancellation inside the next production
                            # generator await, so TurnKernel owns checkpointing.
                            asyncio.current_task().cancel()
                except asyncio.CancelledError:
                    if not (stop_at_compact or stop_at_start):
                        raise
                return owned_metadata

            if phase == "live":
                await submit("WARMUP_CALLER", "warmup-session", {})
                builder.append_assistant("PRE_COMPACTION_WORK " + "previous evidence " * 4_000)
                query_metadata = await submit(USER_INPUT, "live-session", {}, child=("pending-child", PENDING_BODY))
            elif phase == "producer":
                await submit("WARMUP_CALLER", "warmup-session", {}, child=("sampled-child", SAMPLED_BODY))
                assert builder._sampled_through_timestamp_ms > 0
                sampled_through = builder._sampled_through_timestamp_ms
                builder.append_assistant("PRE_COMPACTION_WORK " + "previous evidence " * 4_000)
                query_metadata = await submit(USER_INPUT, "producer-session", {},
                    child=("pending-child", PENDING_BODY), stop_at_compact=True)
                checkpoint = load_latest_run_checkpoint("producer-session", runtime.state_root, conversation_id=CONVERSATION)
                assert checkpoint is not None and checkpoint.context_snapshot["compaction_count"] == 1
                assert checkpoint.context_snapshot["sampled_through_timestamp_ms"] == sampled_through
                _write(root / phase / "checkpoint.json", asdict(checkpoint))
            else:
                if phase == "recovery-new-id":
                    original, = [item for item in runtime.list_parent_notifications(conversation_id=CONVERSATION)
                        if item["status"] == "delivered"]
                    new = runtime.parent_outbox(parent_run_id=original["parent_run_id"],
                        conversation_id=CONVERSATION).enqueue(
                            subagent_id=original["subagent_id"], session_id=original["session_id"],
                            payload=original["payload"], mailbox_epoch=original["mailbox_epoch"],
                            notification_id=original["notification_id"] + "-new",
                            idempotency_key=original["idempotency_key"] + "-independent-new-event")
                    _write(root / phase / "new-independent-notification.json", new.to_dict())
                resume = prepare_run_checkpoint_resume(session_id="recovery-session",
                    requested_conversation_id=CONVERSATION, runtime=runtime)
                assert resume is not None
                _write(root / phase / "resume-selection.json", asdict(resume))
                _store_receipts(root, runtime, phase + "-before-query")
                query_metadata = await submit(resume.user_message, resume.session_id, {
                    "resume_from_checkpoint": True, "resume_checkpoint_run_id": resume.run_id,
                    "resume_checkpoint_session_id": resume.checkpoint_session_id},
                    stop_at_start=phase == "recovery-cancel")
                if phase == "recovery-cancel":
                    checkpoint = load_latest_run_checkpoint(resume.session_id, runtime.state_root, conversation_id=CONVERSATION)
                    assert checkpoint is not None
                    _write(root / phase / "checkpoint.json", asdict(checkpoint))
            _write(root / phase / "completed.json", {**identity, "metadata": _metadata_receipt(query_metadata),
                "snapshot": builder.export_snapshot(), "prompt_context": _delivery_receipt(state),
                "notifications": runtime.list_parent_notifications(conversation_id=CONVERSATION),
                "request_count": len(requests), "errors": errors,
                "run": asdict(runtime.latest_main_run(CONVERSATION))})
            _store_receipts(root, runtime, phase)
            await session.aclose()
    finally:
        await runtime.aclose(release_lease=True)


def _run_process(root, phase):
    # Each process must resolve the fixture's compact threshold, not a mutable
    # account config discovered when the allowlisted environment omits CODEX_HOME.
    codex_home = root / "codex-home"
    codex_home.mkdir(exist_ok=True)
    (codex_home / "config.toml").write_text(
        "model_context_window = 100000\nmodel_auto_compact_token_limit = 8000\n"
    )
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "PYTHONPATH": str(Path(__file__).resolve().parents[3]),
        "PYTHONUNBUFFERED": "1", "MINICODE_STATE_ROOT": str(root / "isolated-app-state"),
        "CODEX_HOME": str(codex_home), "LANG": "en_US.UTF-8"}
    command = [sys.executable, str(Path(__file__).resolve()), "--process", str(root), phase]
    result = subprocess.run(command, cwd=Path(__file__).resolve().parents[3], env=env, capture_output=True, text=True, timeout=35)
    (root / f"{phase}.stdout").write_text(result.stdout)
    (root / f"{phase}.stderr").write_text(result.stderr)
    _write(root / f"{phase}.command.json", {"command": command, "returncode": result.returncode})
    assert result.returncode == 0, result.stdout + result.stderr


def test_pre_turn_compaction_retains_child_result_and_collects_late_arrival_once(tmp_path):
    _run_process(tmp_path, "live")
    root = tmp_path / "live"
    completed = json.loads((root / "completed.json").read_text())
    assert completed["request_count"] == 3 and completed["errors"] == []
    compact, ordinary = [json.dumps(json.loads((root / f"wire/request-{n}.body").read_text()),
                                    ensure_ascii=False) for n in (1, 2)]
    assert compact.count(PENDING_BODY) == 1 and USER_INPUT not in compact and LATE_BODY not in compact
    assert ordinary.count(PENDING_BODY) == ordinary.count(USER_INPUT) == ordinary.count(LATE_BODY) == 1
    assert ordinary.index(SUMMARY) < ordinary.index(PENDING_BODY) < ordinary.index(USER_INPUT) < ordinary.index(LATE_BODY)
    boundary = json.loads((root / "request-2-before-response.json").read_text())
    delivered = boundary["prompt_context"]["delivered_parent_notification_ids"]
    assert len(delivered) == len(boundary["notifications"]) == 2
    for notification in boundary["notifications"]:
        assert notification["notification_id"] in delivered
        assert notification["status"] == "delivered" and notification["attempts"] == 1
    assert {n["notification_id"] for n in completed["notifications"] if n["status"] == "acked"} == set(delivered)


def test_queryengine_process_restart_preserves_pending_mail_first_wire_and_ack(tmp_path):
    _run_process(tmp_path, "producer")
    before = json.loads((tmp_path / "producer/completed.json").read_text())
    compacted = json.loads((tmp_path / "producer/at-compaction.json").read_text())
    pending, = [item for item in before["notifications"] if item["status"] == "delivered"]
    assert compacted["prompt_context"]["delivered_parent_notification_ids"] == [pending["notification_id"]]
    assert before["request_count"] == 2 and before["errors"] == []
    assert PENDING_BODY not in json.dumps(json.loads((tmp_path / "producer/wire/request-0.body").read_text()), ensure_ascii=False)
    assert PENDING_BODY in json.dumps(json.loads((tmp_path / "producer/wire/request-1.body").read_text()), ensure_ascii=False)
    assert USER_INPUT not in (tmp_path / "producer/wire/request-1.body").read_text()
    assert USER_INPUT not in json.dumps(compacted["snapshot"]["history"])
    interrupted_history = json.dumps(before["snapshot"]["history"], ensure_ascii=False)
    assert interrupted_history.count(USER_INPUT) == 1
    assert interrupted_history.index(PENDING_BODY) < interrupted_history.index(USER_INPUT) < interrupted_history.index("<turn_aborted>")
    _run_process(tmp_path, "recovery")
    after = json.loads((tmp_path / "recovery/completed.json").read_text())
    started = json.loads((tmp_path / "recovery/at-run-start.json").read_text())
    boundary = json.loads((tmp_path / "recovery/request-0-before-response.json").read_text())
    assert before["pid"] != after["pid"] and before["runtime_owner_token"] != after["runtime_owner_token"]
    assert before["state_root"] == after["state_root"]
    assert started["metadata"]["checkpoint_origin"]["run_id"] == before["run"]["run_id"]
    assert started["snapshot"]["sampled_through_timestamp_ms"] == compacted["snapshot"]["sampled_through_timestamp_ms"]
    assert started["prompt_context"] == compacted["prompt_context"]
    assert boundary["prompt_context"] == compacted["prompt_context"]
    assert boundary["snapshot"]["sampled_through_timestamp_ms"] == compacted["snapshot"]["sampled_through_timestamp_ms"]
    assert boundary["wire_metadata"]["run_id"] == boundary["metadata"]["run_id"]
    assert boundary["wire_metadata"]["turn_id"] == after["run"]["run_id"]
    assert boundary["wire_metadata"]["minicode_session_id"] == "recovery-session"
    unconsumed, = [item for item in boundary["notifications"] if item["notification_id"] == pending["notification_id"]]
    assert unconsumed["status"] == "delivered" and unconsumed["acked_at_ms"] is None
    assert unconsumed["attempts"] == 1 and unconsumed["delivered_at_ms"] == pending["delivered_at_ms"]
    assert after["request_count"] == 1 and after["errors"] == []
    wire = json.dumps(json.loads((tmp_path / "recovery/wire/request-0.body").read_text()), ensure_ascii=False)
    assert wire.count(PENDING_BODY) == 1
    assert SAMPLED_BODY not in wire and wire.count(USER_INPUT) == 1
    assert wire.index(SUMMARY) < wire.index(PENDING_BODY)
    final, = [item for item in after["notifications"] if item["notification_id"] == pending["notification_id"]]
    assert final["status"] == "acked" and final["acked_at_ms"] >= final["delivered_at_ms"]
    assert "delivered_parent_notification_ids" not in after["prompt_context"]
    assert after["snapshot"]["sampled_through_timestamp_ms"] > before["snapshot"]["sampled_through_timestamp_ms"]
    assert after["run"]["run_id"] != before["run"]["run_id"] and after["run"]["status"] == "completed"
    for session_id in ("producer-session", "recovery-session"):
        assert not list(get_checkpoint_dir(session_id, Path(after["state_root"])).glob("*.json"))


def test_new_id_with_identical_author_recipient_and_body_is_independently_delivered(tmp_path):
    _run_process(tmp_path, "producer")
    before = json.loads((tmp_path / "producer/completed.json").read_text())
    pending, = [item for item in before["notifications"] if item["status"] == "delivered"]
    _run_process(tmp_path, "recovery-new-id")
    after = json.loads((tmp_path / "recovery-new-id/completed.json").read_text())
    started = json.loads((tmp_path / "recovery-new-id/at-run-start.json").read_text())
    boundary = json.loads((tmp_path / "recovery-new-id/request-0-before-response.json").read_text())
    new = json.loads((tmp_path / "recovery-new-id/new-independent-notification.json").read_text())
    assert new["notification_id"] != pending["notification_id"]
    assert new["payload"] == pending["payload"]
    assert started["prompt_context"]["delivered_parent_notification_ids"] == [pending["notification_id"]]
    assert set(boundary["prompt_context"]["delivered_parent_notification_ids"]) == {pending["notification_id"], new["notification_id"]}
    fingerprints = boundary["prompt_context"]["delivered_parent_notification_evidence"]
    assert fingerprints[pending["notification_id"]] == fingerprints[new["notification_id"]]
    wire = json.dumps(json.loads((tmp_path / "recovery-new-id/wire/request-0.body").read_text()), ensure_ascii=False)
    assert wire.count(PENDING_BODY) == 2 and SAMPLED_BODY not in wire
    for item in boundary["notifications"]:
        if item["notification_id"] in fingerprints:
            assert item["status"] == "delivered" and item["acked_at_ms"] is None and item["attempts"] == 1
    for item in after["notifications"]:
        if item["notification_id"] in fingerprints:
            assert item["status"] == "acked" and item["attempts"] == 1
    assert after["request_count"] == 1 and after["errors"] == []


def test_independent_process_can_checkpoint_recovery_again_before_first_ordinary_request(tmp_path):
    _run_process(tmp_path, "producer")
    before = json.loads((tmp_path / "producer/completed.json").read_text())
    pending, = [item for item in before["notifications"] if item["status"] == "delivered"]
    _run_process(tmp_path, "recovery-cancel")
    interrupted = json.loads((tmp_path / "recovery-cancel/completed.json").read_text())
    assert interrupted["request_count"] == 0 and interrupted["errors"] == []
    assert interrupted["run"]["status"] == "cancelled"
    assert interrupted["metadata"]["checkpoint_status"] == "saved"
    assert interrupted["metadata"]["checkpoint_sequence"] > 0
    interrupted_checkpoint = json.loads((tmp_path / "recovery-cancel/checkpoint.json").read_text())
    original_checkpoint = json.loads((tmp_path / "producer/checkpoint.json").read_text())
    assert interrupted_checkpoint["run_id"] == interrupted["run"]["run_id"]
    assert interrupted_checkpoint["context_snapshot"]["history"] == original_checkpoint["context_snapshot"]["history"]
    assert interrupted_checkpoint["context_snapshot"]["parent_notification_deliveries"]["deliveries"] == original_checkpoint["context_snapshot"]["parent_notification_deliveries"]["deliveries"]
    assert interrupted["prompt_context"] == before["prompt_context"]
    assert interrupted["snapshot"]["sampled_through_timestamp_ms"] == before["snapshot"]["sampled_through_timestamp_ms"]
    _run_process(tmp_path, "recovery")
    after = json.loads((tmp_path / "recovery/completed.json").read_text())
    boundary = json.loads((tmp_path / "recovery/request-0-before-response.json").read_text())
    assert len({before["pid"], interrupted["pid"], after["pid"]}) == 3
    assert boundary["metadata"]["checkpoint_origin"]["run_id"] == interrupted["run"]["run_id"]
    assert boundary["prompt_context"] == before["prompt_context"]
    wire = json.dumps(json.loads((tmp_path / "recovery/wire/request-0.body").read_text()), ensure_ascii=False)
    assert wire.count(PENDING_BODY) == 1 and SAMPLED_BODY not in wire
    final, = [item for item in after["notifications"] if item["notification_id"] == pending["notification_id"]]
    assert final["status"] == "acked" and final["attempts"] == 1
    assert after["request_count"] == 1 and after["errors"] == [] and after["run"]["status"] == "completed"


if __name__ == "__main__":
    assert sys.argv[1] == "--process"
    asyncio.run(_process(Path(sys.argv[2]), sys.argv[3]))
