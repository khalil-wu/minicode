from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import routes_chat
from backend.conversations.public_projection import project_public_transcript_message, turn_diff_file_summaries
from backend.conversations.repository import ConversationRepository
from backend.ws.payload_contracts import validate_session_projection_payload
from backend.ws.session_restore import SessionRestoreManager


def _message(conversation_id, patch, *, source="tool", truncated=False):
    return {"id": "answer", "role": "assistant", "content": "Page complete", "terminal_status": "failed",
            "termination_reason": "api_error", "metadata": {"turn_diff": {
                "thread_id": conversation_id, "conversation_id": conversation_id, "message_id": "answer",
                "turn_id": "turn-1", "revision": 3, "diff": patch, "source": source,
                **({"truncated": truncated} if truncated is not None else {}),
            }}}


def _large_patch():
    return "diff --git a/index.html b/index.html\n--- a/index.html\n+++ b/index.html\n@@ -0,0 +5000 @@\n" + ("+" + "x" * 1024 + "\n") * 5000


def test_wire_page_defers_large_diff_but_persistence_and_indexed_read_retain_every_character(tmp_path, monkeypatch):
    repo = ConversationRepository(tmp_path)
    patch = _large_patch()
    record = repo.create_conversation(conversation_id="conv-diff-history", transcript=[_message("conv-diff-history", patch)])
    assert record.transcript[0]["metadata"]["turn_diff"]["diff"] == patch
    cold = ConversationRepository(tmp_path)
    monkeypatch.setattr(cold, "_read_generation", lambda *args: (_ for _ in ()).throw(AssertionError("private checkpoint read")))
    view = cold.get_conversation_view(record.id)
    shown = view["transcript"][0]["metadata"]["turn_diff"]
    assert shown["diff"] is None and shown["deferred"] is True and shown["truncated"] is False
    assert shown["files"] == [{"path": "index.html", "additions": 5000, "deletions": 0}]
    validate_session_projection_payload({"type": "conversation.switched", "conversation_id": record.id, "conversation": view})
    result = cold.get_message_turn_diff(record.id, "answer", turn_id="turn-1", revision=3)
    assert result["diff"] == patch and result["truncated"] is False
    assert project_public_transcript_message(view["transcript"][0])["metadata"]["turn_diff"] == shown


@pytest.mark.asyncio
async def test_legacy_workspace_diff_restores_without_rewriting_or_hiding_the_old_record(tmp_path):
    repo = ConversationRepository(tmp_path)
    header = "diff --git a/qa/chrome-profile/listdata.json b/qa/chrome-profile/listdata.json\n--- /dev/null\n+++ b/qa/chrome-profile/listdata.json\n@@ -0,0 +1 @@\n+"
    patch = header + "x" * (4_194_304 - len(header) - 3) + "..."
    record = repo.create_conversation(conversation_id="conv-legacy-diff", transcript=[_message("conv-legacy-diff", patch, source="workspace_snapshot", truncated=None)])
    before = record.transcript[0]["metadata"]["turn_diff"]["diff"]
    restored = await SessionRestoreManager(ConversationRepository(tmp_path)).restore_session("session-diff", record.id)
    assert restored["restored"] and restored["error"] is None
    metadata = restored["messages"][0]["metadata"]["turn_diff"]
    assert metadata["diff"] is None and metadata["deferred"] and metadata["truncated"]
    validate_session_projection_payload({"type": "conversation.switched", "conversation_id": record.id,
                                         "conversation": ConversationRepository(tmp_path).get_conversation_view(record.id)})
    after = ConversationRepository(tmp_path).get_message_turn_diff(record.id, "answer", turn_id="turn-1", revision=3)
    assert after["diff"] == before and after["source"] == "workspace_snapshot" and after["truncated"]


def test_deferred_http_read_uses_exact_message_turn_revision_and_rejects_retired_owners(tmp_path, monkeypatch):
    repo = ConversationRepository(tmp_path)
    patch = _large_patch()
    record = repo.create_conversation(conversation_id="conv-http-diff", transcript=[_message("conv-http-diff", patch)])
    session = SimpleNamespace(conversation_repo=ConversationRepository(tmp_path))
    monkeypatch.setattr(routes_chat._state, "ws_manager", SimpleNamespace(get_session=lambda owner: session if owner == "session-diff" else None))
    app = FastAPI()
    app.include_router(routes_chat.router)
    client = TestClient(app)
    url = f"/api/conversations/{record.id}/messages/answer/turn-diff"
    params = {"session_id": "session-diff", "turn_id": "turn-1", "revision": 3}
    response = client.get(url, params=params)
    assert response.status_code == 200 and response.json()["diff"] == patch
    assert client.get(url, params={**params, "revision": 2}).status_code == 409
    assert client.get(url, params={**params, "turn_id": "other-turn"}).status_code == 409
    assert client.get(url, params={**params, "session_id": "other-session"}).status_code == 404
    assert client.get(url.replace("/answer/", "/other-message/"), params=params).status_code == 404
    assert repo.delete_conversation(record.id)
    assert client.get(url, params=params).status_code == 404


def test_diff_summary_keeps_rename_binary_and_literal_header_lines_inside_hunks():
    patch = ("diff --git a/old name.js b/new name.js\nsimilarity index 90%\nrename from old name.js\nrename to new name.js\n"
             "--- a/old name.js\n+++ b/new name.js\n@@ -1 +1,2 @@\n-old\n+++ b/literal-content\n+new\n"
             "diff --git a/icon.png b/icon.png\nBinary files a/icon.png and b/icon.png differ\n")
    assert turn_diff_file_summaries(patch) == [
        {"path": "new name.js", "old_path": "old name.js", "additions": 2, "deletions": 1},
        {"path": "icon.png", "additions": 0, "deletions": 0, "is_binary": True},
    ]


def test_diff_summary_decodes_git_quoted_header_names():
    patch = ('diff --git "a/quote\\"name.ts" "b/quote\\"name.ts"\n--- "a/quote\\"name.ts"\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n'
             'diff --git a/plain.ts "b/tab\\tname.ts"\nsimilarity index 100%\nrename from plain.ts\nrename to "tab\\tname.ts"\n'
             'diff --git "a/\\344\\270\\255.ts" "b/\\344\\270\\255.ts"\n--- "a/\\344\\270\\255.ts"\n+++ "b/\\344\\270\\255.ts"\n@@ -1 +1 @@\n-a\n+b\n')
    assert turn_diff_file_summaries(patch) == [
        {"path": 'quote"name.ts', "additions": 0, "deletions": 1},
        {"path": "tab\tname.ts", "old_path": "plain.ts", "additions": 0, "deletions": 0},
        {"path": "中.ts", "additions": 1, "deletions": 1},
    ]


@pytest.mark.parametrize("invalid_file", [None, 4, {"path": "a.js", "additions": -1, "deletions": 0},
                                          {"path": "a.js", "additions": 1, "deletions": 0, "is_binary": "yes"}])
def test_restore_contract_rejects_invalid_deferred_file_summaries(invalid_file):
    message = _message("conv-diff-contract", None)
    message["metadata"]["turn_diff"].update(deferred=True, files=[invalid_file])
    with pytest.raises(ValueError):
        validate_session_projection_payload({"type": "conversation.switched", "conversation_id": "conv-diff-contract",
                                             "conversation": {"id": "conv-diff-contract", "transcript": [message]}})


@pytest.mark.asyncio
async def test_shell_mutation_leaves_committed_patch_aggregate_intact_while_git_diff_tracks_disk(tmp_path):
    import subprocess
    from backend.agent.turn_diff_tracker import TurnDiffTracker
    from backend.artifact.store import ArtifactStore
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.sandbox import SandboxPolicy
    from backend.tests.support.native_command_harness import configure_command_context, execute_command
    from backend.tools.apply_patch import ApplyPatchTool
    from backend.tools.command_tool import RunCommandTool

    workspace = tmp_path / "repo"
    workspace.mkdir()
    subprocess.run(["git", "init"], cwd=workspace, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=workspace, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Test User"], cwd=workspace, check=True, capture_output=True)
    target = workspace / "a.py"
    target.write_text("old\n", encoding="utf-8")
    subprocess.run(["git", "add", "a.py"], cwd=workspace, check=True, capture_output=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=workspace, check=True, capture_output=True)

    tracker = TurnDiffTracker()
    events = []
    async def emit(kind, data):
        events.append({"kind": kind, "data": data})

    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=workspace)
    context.turn_diff_tracker = tracker
    context.emit_event = emit
    context.conversation_id = "conv-harness-diff"
    context.metadata["run_id"] = "turn-harness-diff"

    patch_res = await ApplyPatchTool().execute({
        "patch": "*** Begin Patch\n*** Update File: a.py\n@@\n-old\n+new\n*** End Patch"
    }, context)
    assert not patch_res.is_error
    after_patch = tracker.snapshot()
    assert after_patch.revision == 1
    assert "-old\n+new" in (after_patch.unified_diff or "")
    assert len(events) == 1

    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    try:
        cmd_tool = RunCommandTool(artifacts)
        configure_command_context(cmd_tool, context, sandbox_policy=SandboxPolicy.bypass())
        events.clear()
        no_op = await execute_command(cmd_tool, {"command": "printf 'no-op\\n'"}, context)
        assert not no_op.is_error
        assert tracker.snapshot() == after_patch
        assert [event for event in events if event["kind"] == "turn.diff.updated"] == []

        write_cmd = await execute_command(cmd_tool, {"command": "printf 'shell-edited\\n' > a.py"}, context)
        assert not write_cmd.is_error
        assert target.read_text(encoding="utf-8") == "shell-edited\n"
        # Turn patch aggregate stays on the committed patch (old -> new), decoupled from shell exec.
        assert tracker.snapshot() == after_patch
        assert [event for event in events if event["kind"] == "turn.diff.updated"] == []
        # Independent workspace Git diff reflects real disk content (old -> shell-edited).
        git_diff = subprocess.run(["git", "diff", "--", "a.py"], cwd=workspace, check=True, capture_output=True, text=True).stdout
        assert "-old\n+shell-edited" in git_diff
    finally:
        artifacts.shutdown()


def test_diff_summary_handles_imported_crlf_headers_and_dev_null_without_trailing_cr_or_fake_old_path():
    added_lines = "".join(f"+<div>imported-line-{i:04d}</div>\r\n" for i in range(4000))
    crlf_new_file = (
        "diff --git a/index.html b/index.html\r\n"
        "new file mode 100644\r\n"
        "index 0000000..1234567\r\n"
        "--- /dev/null\r\n"
        "+++ b/index.html\r\n"
        "@@ -0,0 +1,4000 @@\r\n"
        + added_lines
    )
    crlf_mixed_patch = (
        crlf_new_file
        + "diff --git a/legacy.ts b/legacy.ts\r\n"
        + "deleted file mode 100644\r\n"
        + "--- a/legacy.ts\r\n"
        + "+++ /dev/null\r\n"
        + "@@ -1,2 +0,0 @@\r\n"
        + "-old1\r\n"
        + "-old2\r\n"
        + "diff --git a/old name.ts b/new name.ts\r\n"
        + "similarity index 95%\r\n"
        + "rename from old name.ts\r\n"
        + "rename to new name.ts\r\n"
        + "--- a/old name.ts\r\n"
        + "+++ b/new name.ts\r\n"
        + "@@ -1 +1 @@\r\n"
        + "-before\r\n"
        + "+after\r\n"
        + 'diff --git "a/tab\\t\\344\\270\\255.ts" "b/tab\\t\\344\\270\\255.ts"\r\n'
        + '--- "a/tab\\t\\344\\270\\255.ts"\r\n'
        + '+++ "b/tab\\t\\344\\270\\255.ts"\r\n'
        + "@@ -1 +1 @@\r\n"
        + "-x\r\n"
        + "+y\r\n"
    )

    assert turn_diff_file_summaries(crlf_mixed_patch) == [
        {"path": "index.html", "additions": 4000, "deletions": 0},
        {"path": "legacy.ts", "additions": 0, "deletions": 2},
        {"path": "new name.ts", "old_path": "old name.ts", "additions": 1, "deletions": 1},
        {"path": "tab\t中.ts", "additions": 1, "deletions": 1},
    ]

    projected = project_public_transcript_message(_message("conv-crlf-defer", crlf_new_file), defer_turn_diff=True)
    deferred = projected["metadata"]["turn_diff"]
    assert deferred["deferred"] is True
    assert deferred["files"] == [{"path": "index.html", "additions": 4000, "deletions": 0}]
    assert "old_path" not in deferred["files"][0]
    assert "\r" not in deferred["files"][0]["path"]
