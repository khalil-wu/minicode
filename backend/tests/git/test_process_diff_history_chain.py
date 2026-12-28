"""Complete file changes survive real file IO and the public history chain."""

from __future__ import annotations

import asyncio
from copy import deepcopy
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.agent.message import AgentEvent
from backend.agent.tool_execution import generate_diff
from backend.agent.turn_state import AgentTurnState
from backend.api import routes_chat
from backend.conversations.public_projection import (
    project_public_tool_call,
    project_public_transcript_message,
    tool_history_revision,
)
from backend.conversations.repository import ConversationRepository
from backend.diff.unified import count_unified_diff_changes
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.permissions.review import build_structured_diff_payload, generate_unified_diff
from backend.secret_redaction import redact_secrets
from backend.tools.write_file import WriteFileTool


@pytest.fixture
def large_written_file(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    secret = "sk-" + "S" * 64
    content = "".join(f"line-{index:04d} {'x' * 1024}\n" for index in range(350))
    content += f"{secret}\n完整尾部 AFTER_PREVIOUS_PATCH_LIMIT\n"
    args = {"file_path": "large.txt", "content": content}
    original_args = deepcopy(args)
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=workspace)
    generated = generate_diff("write_file", args, workspace_root=workspace, tool_ctx=context)
    assert generated is not None and generated["format"] == "structured"
    patch = generated["files"][0]["patch"]
    assert len(patch) > 262_144
    assert count_unified_diff_changes(patch) == (
        generated["stats"]["additions"], generated["stats"]["deletions"],
    )
    result = asyncio.run(WriteFileTool().execute(args, context))
    assert not result.is_error
    assert (workspace / "large.txt").read_text(encoding="utf-8") == content
    assert args == original_args
    return workspace, args, result, generated, secret


@pytest.mark.parametrize("representation", ["structured", "legacy", "raw"])
@pytest.mark.parametrize("storage_path", ["checkpoint", "projection_log"])
def test_large_real_write_diff_survives_turn_commit_cold_read_and_tool_http_history(
    tmp_path, monkeypatch, large_written_file, representation, storage_path,
):
    workspace, args, result, generated, secret = large_written_file
    patch = generated["files"][0]["patch"]
    if representation == "structured":
        payload = generated
        body_key = "patch"
    elif representation == "legacy":
        payload = {"plus": generated["stats"]["additions"], "minus": generated["stats"]["deletions"], "patch": patch}
        body_key = "patch"
    else:
        # The same real file change can arrive from a legacy raw transport.
        payload = {"format": "raw", "raw": patch}
        body_key = "raw"
    original_payload = deepcopy(payload)
    expected = deepcopy(payload)
    if representation == "structured":
        for file in expected["files"]:
            file["patch"] = redact_secrets(file["patch"])
    else:
        expected[body_key] = redact_secrets(expected[body_key])

    turn = AgentTurnState(now_ms=lambda: 1_000)
    call = AgentEvent.tool_call(id="real-write", name="write_file", args=args, status="running")
    turn.record_tool_call(call.data)
    event = AgentEvent.tool_result(id=call.data["id"], summary=result.content, diff=payload, is_error=result.is_error)
    original_event = deepcopy(event.data)
    turn.record_tool_result(event.data)
    snapshot = turn.finalize(terminal_status="completed")
    assert snapshot.tool_calls[0]["diff"] == expected
    assert event.data == original_event and payload == original_payload

    message = {"id": "answer", "role": "assistant", "turn_id": "write-turn", "content": snapshot.content,
               "terminal_status": "completed", "blocks": snapshot.blocks, "tool_calls": snapshot.tool_calls}
    original_message = deepcopy(message)
    storage = tmp_path / "conversations"
    repository = ConversationRepository(storage)
    owner = repository.create_conversation(workspace_root=str(workspace), memory_mode="disabled")
    if storage_path == "projection_log":
        repository.commit_turn_projection(owner.id, assistant_message={**message, "terminal_status": "partial"},
                                          context_delta={"set": {}, "removed": []}, partial=True)
        repository.commit_turn_projection(owner.id, assistant_message=message,
                                          context_delta={"set": {}, "removed": []})
    else:
        repository.commit_turn_projection(owner.id, assistant_message=message, context_snapshot={"history": []})
    assert message == original_message

    cold = ConversationRepository(storage).get_conversation(owner.id)
    assert cold is not None
    restored = cold.transcript[0]
    assert restored["blocks"][0]["record"]["diff"] == expected
    assert restored["tool_calls"][0]["diff"] == expected
    assert project_public_transcript_message(restored)["blocks"][0]["record"]["diff"] == expected
    wire = ConversationRepository(storage).get_conversation_view(owner.id)
    assert wire["transcript"][0]["blocks"][0]["record"]["diff"] == expected

    tools_repository = ConversationRepository(storage)
    monkeypatch.setattr(routes_chat._state, "ws_manager", SimpleNamespace(
        get_session=lambda session_id: SimpleNamespace(conversation_repo=tools_repository) if session_id == "session" else None,
    ))
    app = FastAPI()
    app.include_router(routes_chat.router)
    with TestClient(app) as client:
        response = client.get(f"/api/conversations/{owner.id}/messages/answer/tools", params={
            "session_id": "session", "before": len(restored["blocks"]), "revision": tool_history_revision(restored),
        })
    assert response.status_code == 200
    restored_diff = response.json()["blocks"][0]["record"]["diff"]
    assert restored_diff == expected
    restored_patch = restored_diff["files"][0]["patch"] if representation == "structured" else restored_diff[body_key]
    assert restored_patch == redact_secrets(patch)
    assert count_unified_diff_changes(restored_patch) == (
        generated["stats"]["additions"], generated["stats"]["deletions"],
    )
    assert secret not in restored_patch and "[REDACTED_SECRET]" in restored_patch
    assert restored_patch.endswith("+完整尾部 AFTER_PREVIOUS_PATCH_LIMIT\n")


def test_real_rename_producer_preserves_old_path_size_and_both_count_spellings(tmp_path):
    (tmp_path / "before.txt").write_text("old\n", encoding="utf-8")
    args = {"patch": "*** Begin Patch\n*** Update File: before.txt\n*** Move to: after.txt\n@@\n-old\n+new\n*** End Patch"}
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path)
    generated = generate_diff("apply_patch", args, workspace_root=tmp_path, tool_ctx=context)
    assert generated is not None and generated["files"][0]["status"] == "renamed"
    original = deepcopy(generated)
    # Already persisted legacy records may carry both accepted count spellings.
    generated.update(plus=generated["stats"]["additions"], minus=generated["stats"]["deletions"],
                     additions=generated["stats"]["additions"], deletions=generated["stats"]["deletions"])
    generated["files"][0].update(plus=1, minus=1)
    before_projection = deepcopy(generated)
    projected = project_public_tool_call({"id": "rename", "name": "apply_patch", "args": {}, "diff": generated})["diff"]
    assert generated == before_projection
    assert projected["stats"] == original["stats"]
    assert projected["plus"] == projected["additions"] == 1
    assert projected["minus"] == projected["deletions"] == 1
    file = projected["files"][0]
    assert file["plus"] == file["additions"] == 1 and file["minus"] == file["deletions"] == 1
    assert file["old_path"] == file["oldPath"] == "before.txt"
    assert file["size_bytes"] == len("new\n".encode("utf-8"))
    assert file["status"] == "renamed" and file["patch"] == original["files"][0]["patch"]


@pytest.mark.parametrize("raw", ["", "token=12345678\n完整尾部\n"])
def test_raw_producer_body_keeps_empty_values_and_complete_redaction_expansion(raw):
    generated = build_structured_diff_payload("raw.txt", raw)
    assert generated["format"] == "raw"
    projected = project_public_tool_call({"id": "raw", "name": "write_file", "args": {}, "diff": generated})["diff"]
    assert projected == {"format": "raw", "raw": redact_secrets(raw)}
    assert generated == {"format": "raw", "raw": raw}
    if raw:
        assert len(projected["raw"]) > len(raw)


def test_structured_file_collection_keeps_each_real_producer_entry():
    files = [build_structured_diff_payload(f"file-{index}.txt", generate_unified_diff(f"file-{index}.txt", "", f"{index}\n"))["files"][0]
             for index in range(2_050)]
    payload = {"format": "structured", "stats": {"files_count": len(files), "additions": len(files), "deletions": 0}, "files": files}
    original = deepcopy(payload)
    projected = project_public_tool_call({"id": "many-files", "name": "apply_patch", "args": {}, "diff": payload})["diff"]
    assert projected == payload and payload == original
    assert projected["files"][-1]["patch"] == files[-1]["patch"]


def test_diff_projection_keeps_field_filtering_and_does_not_mutate_invalid_input():
    payload = {"format": ["raw"], "patch": {"private": "body"}, "raw": 7,
               "plus": True, "minus": -1, "additions": float("inf"), "deletions": "invalid",
               "stats": {"files_count": False, "additions": -1, "deletions": "invalid", "private": "drop"},
               "files": [None, [], {"path": "", "patch": "drop"},
                         {"path": "valid.txt", "plus": 3, "minus": 0, "additions": True, "deletions": -1,
                          "size_bytes": -4, "patch": ["invalid"], "status": "modified", "private": "drop"}],
               "private": {"must": "not survive"}}
    original = deepcopy(payload)
    projected = project_public_tool_call({"id": "invalid", "name": "write_file", "args": {}, "diff": payload})["diff"]
    assert projected == {"files": [{"path": "valid.txt", "plus": 3, "minus": 0, "status": "modified"}]}
    assert payload == original
