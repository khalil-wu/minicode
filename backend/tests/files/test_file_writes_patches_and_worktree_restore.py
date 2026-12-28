from __future__ import annotations

import asyncio
import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.agent.run_context import RunContext
from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.agent.tool_execution import _execution_arguments_for_tool, store_result, subagent_scope_guard_reason
from backend.conversations.models import ConversationRecord
from backend.conversations.repository import ConversationRepository
from backend.hooks.manager import HookEvent, HookResult
from backend.llm.base import ToolCallEvent
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools import worktree_tools
from backend.tools.apply_patch import ApplyPatchTool, build_apply_patch_diff_payload
from backend.tools.apply_patch_parser import apply_update_hunks, parse_patch
from backend.tools.edit_file import EditFileTool
from backend.tools.file_tools_common import content_hash
from backend.tools.registry import ToolRegistry
from backend.tools.worktree_tools import CreateWorktreeTool, RemoveWorktreeTool
from backend.tools.write_file import WriteFileTool
from backend.workspace.worktree import WorktreeManager


def _context(root, events):
    async def emit(kind, payload):
        events.append((kind, payload))

    return ToolExecutionContext(
        permission=PermissionContext(mode="bypass"), workspace_root=root,
        emit_event=emit, tool_call_id="audit-repair", conversation_id="audit",
    )


@pytest.mark.parametrize(("path", "read_only", "allowed"), [
    ("allowed/note.txt", False, True),
    ("other/note.txt", False, False),
    ("allowed/note.txt", True, False),
])
def test_write_file_respects_subagent_write_scope(tmp_path, path, read_only, allowed):
    context = _context(tmp_path, [])
    context.metadata.update({"write_scope": ["allowed"], "read_only": read_only})
    registry = ToolRegistry()
    registry.register(WriteFileTool())
    call = ToolCallEvent(id="scoped-write", name="write_file", arguments={
        "file_path": path, "content": "updated",
    })
    reason = subagent_scope_guard_reason(call, registry, context)
    assert (not reason) is allowed


def test_write_file_scope_and_hash_use_its_declared_path_not_an_unrelated_alias(tmp_path):
    actual = tmp_path / "other" / "note.txt"
    alias = tmp_path / "allowed" / "note.txt"
    actual.parent.mkdir()
    alias.parent.mkdir()
    actual.write_text("actual file", encoding="utf-8")
    alias.write_text("unrelated file", encoding="utf-8")
    context = _context(tmp_path, [])
    context.metadata.update({"write_scope": ["allowed"], "_read_file_hashes": {
        str(actual): content_hash("actual file"), str(alias): content_hash("unrelated file"),
    }})
    registry = ToolRegistry()
    registry.register(WriteFileTool())
    call = ToolCallEvent(id="write-alias", name="write_file", arguments={
        "file_path": "other/note.txt", "path": "allowed/note.txt",
        "content": "updated",
    })
    assert subagent_scope_guard_reason(call, registry, context)
    execution_args = _execution_arguments_for_tool(call, tool_registry=registry, tool_ctx=context)
    assert execution_args["expected_hash"] == content_hash("actual file")
    assert "expected_hash" not in call.arguments


def test_patch_partial_failure_publishes_only_committed_changes(tmp_path):
    base = tmp_path / "base.txt"
    base.write_text("before\n", encoding="utf-8")
    (tmp_path / "blocker").write_text("occupied", encoding="utf-8")
    events = []
    context = _context(tmp_path, events)

    async def run():
        await EditFileTool().execute({"file_path": "base.txt", "old_string": "before", "new_string": "after"}, context)
        return await ApplyPatchTool().execute({"patch": (
            "*** Begin Patch\n*** Add File: first.txt\n+committed\n"
            "*** Add File: blocker/second.txt\n+not committed\n*** End Patch"
        )}, context)

    result = asyncio.run(run())
    assert result.is_error and result.status == "partial"
    assert (tmp_path / "first.txt").read_text(encoding="utf-8") == "committed\n"
    files = result.runtime_metadata["committed_diff"]["files"]
    assert [entry["path"] for entry in files] == ["first.txt"]
    final_diff = events[-1][1]["diff"]
    assert "base.txt" in final_diff and "first.txt" in final_diff
    assert "second.txt" not in final_diff and "not committed" not in final_diff


def test_patch_failed_move_reports_destination_write_without_source_deletion(tmp_path, monkeypatch):
    source = tmp_path / "source.txt"
    source.write_text("original\n", encoding="utf-8")
    context = _context(tmp_path, [])
    context.metadata["_read_file_hashes"] = {str(source): content_hash("original\n")}
    unlink = Path.unlink

    def fail_source(self, *args, **kwargs):
        if self == source:
            raise PermissionError("source remains open")
        return unlink(self, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", fail_source)
    result = asyncio.run(ApplyPatchTool().execute({"patch": (
        "*** Begin Patch\n*** Update File: source.txt\n*** Move to: destination.txt\n*** End Patch"
    )}, context))
    assert result.status == "partial" and source.exists()
    assert (tmp_path / "destination.txt").read_text(encoding="utf-8") == "original\n"
    file = result.runtime_metadata["committed_diff"]["files"][0]
    assert file["path"] == "destination.txt" and file["status"] == "added"
    assert "destination.txt" in result.content
    assert "source.txt" not in context.turn_diff_tracker.snapshot().unified_diff


@pytest.mark.parametrize("context_line,patch_line", [
    ("keep()  ", "keep()"), ("    keep()", "keep()"),
    ("# keep – punctuation", "# keep - punctuation"),
    ("# keep\u2028text", "# keep\u2028text"),
])
def test_patch_lenient_context_preserves_original_bytes(context_line, patch_line):
    original = "head\r\nold\n" + context_line + "\r\nlast\n"
    patch = "*** Begin Patch\n*** Update File: f\n@@\n head\n-old\n+new\n " + patch_line + "\n*** End Patch"
    result = apply_update_hunks(original, parse_patch(patch)[0].hunks, "f")
    assert result == "head\r\nnew\r\n" + context_line + "\r\nlast\n"


def test_patch_contextless_append_preserves_real_blank_line():
    patch = "*** Begin Patch\n*** Update File: f\n@@\n+appended\n*** End Patch"
    assert apply_update_hunks("before\n\n", parse_patch(patch)[0].hunks, "f") == "before\n\nappended\n"


def test_hook_worktree_registration_survives_repository_reload(tmp_path, monkeypatch):
    owner = tmp_path / "repo"
    owner.mkdir()
    (owner / ".git").mkdir()
    path = owner / "custom-hook-checkout"
    repository = ConversationRepository(tmp_path / "conversations")
    record = repository.create_conversation(workspace_root=str(owner), worktree_path="existing-chat-binding")
    calls = []

    class Hooks:
        def has_hooks(self, event):
            return event in {HookEvent.WORKTREE_CREATE, HookEvent.WORKTREE_REMOVE}
        async def run_worktree_create(self, **kwargs):
            return HookResult(worktree_path=str(path))
        async def run_worktree_remove(self, **kwargs):
            calls.append(kwargs["path"])
            return HookResult()

    async def no_git(_context):
        pytest.fail("registered hook checkout was routed to Git")

    monkeypatch.setattr(worktree_tools, "_resolve_worktree_manager", no_git)
    context = _context(owner, [])
    context.conversation_id = record.id
    context.run_context = RunContext(hook_manager=Hooks(), conversation_repository=repository)
    created = asyncio.run(CreateWorktreeTool().execute({"path": "requested"}, context))
    assert not created.is_error
    worktree_tools._HOOK_CREATED_WORKTREES.clear()
    reloaded = ConversationRepository(repository.storage_root)
    context.run_context.conversation_repository = reloaded
    saved = reloaded.get_conversation(record.id)
    assert saved.worktree_path == "existing-chat-binding"
    assert saved.worktree_registrations[0]["backend"] == "hook"
    clone = reloaded.clone_conversation(record.id)
    assert clone.worktree_registrations == []
    removed = asyncio.run(RemoveWorktreeTool().execute({"path": str(path)}, context))
    assert not removed.is_error
    assert calls == [str(path)]
    assert reloaded.get_conversation(record.id).worktree_registrations == []


def test_old_conversation_defaults_worktree_registration_to_empty():
    record = ConversationRecord.from_dict({"id": "old", "worktree_path": "existing"})
    assert record.worktree_registrations == [] and record.worktree_path == "existing"


def test_worktree_restore_occupied_file_uses_existing_suffix_rule(tmp_path):
    occupied = tmp_path / "checkout"
    occupied.write_text("retain", encoding="utf-8")
    record = SimpleNamespace(id="snapshot123456", snapshot_sha="abc", main_repo_path=str(tmp_path), original_path=str(occupied))
    manager = object.__new__(WorktreeManager)
    manager.repo_root = tmp_path
    manager._snapshot_store = SimpleNamespace(get=lambda _: record)
    calls = []
    manager._git_ok = lambda root, *args: calls.append((root, args)) or True
    result = manager.restore_snapshot(record.id)
    assert result.restored and result.path == tmp_path / "checkout-restored"
    assert occupied.read_text(encoding="utf-8") == "retain"
    assert calls[0][1] == ("worktree", "add", "--detach", str(result.path), "abc")


def test_worktree_dirty_check_uses_bound_runner_without_service_policy(tmp_path, monkeypatch):
    manager = object.__new__(WorktreeManager)
    manager.repo_root = tmp_path
    calls = []
    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        return subprocess.CompletedProcess(argv, 0, " M changed.txt\n", "")
    manager._git_runner = run
    monkeypatch.setattr("backend.services.workspace_service.run_readonly_git", lambda *a, **k: pytest.fail("dirty check rebuilt snapshot policy"))
    assert manager.has_local_changes(tmp_path / "linked")
    assert calls[0][1]["cwd"] == tmp_path / "linked"
    assert "--ignored" in calls[0][0] and "--no-optional-locks" in calls[0][0]


def test_store_result_preserves_real_partial_patch_diff_over_proposed_diff(tmp_path):
    (tmp_path / "blocker").write_text("occupied", encoding="utf-8")
    context = _context(tmp_path, [])
    patch = ("*** Begin Patch\n*** Add File: first.txt\n+committed\n"
        "*** Add File: blocker/second.txt\n+never committed\n*** End Patch")
    proposed = build_apply_patch_diff_payload(patch, context)
    assert len(proposed["files"]) == 2
    tool = ApplyPatchTool()
    call = ToolCallEvent(id="partial-patch", name=tool.name, arguments={"patch": patch})
    result = asyncio.run(tool.execute(call.arguments, context))
    registry = ToolRegistry()
    registry.register(tool)
    builder = ContextBuilder()
    builder.append_user("apply patch")
    builder.append_assistant_tool_calls([call])
    state = AgentState(user_message="apply patch")
    event = store_result(call, result, builder, state, diff=proposed, tool_ctx=context, tool_registry=registry)
    assert event.data["status"] == "partial" and event.data["is_error"]
    assert event.data["diff"] == result.runtime_metadata["committed_diff"]
    assert [file["path"] for file in event.data["diff"]["files"]] == ["first.txt"]
    assert "second.txt" not in json.dumps(event.data["diff"])


@pytest.mark.asyncio
async def test_write_file_reports_an_external_change_instead_of_crashing(tmp_path):
    target = tmp_path / "analysis.txt"
    target.write_text("x = 1\n", encoding="utf-8")
    stale = content_hash(target.read_text(encoding="utf-8"))
    target.write_text("x = 2  # saved externally\n", encoding="utf-8")
    result = await WriteFileTool().execute({"file_path": "analysis.txt",
        "content": "x = 3\n", "expected_hash": stale}, context=_context(tmp_path, []))
    assert result.is_error
    assert "changed on disk" in result.content
    assert result.display_summary == "File changed on disk"
    assert "saved externally" in target.read_text(encoding="utf-8")


@pytest.mark.asyncio
async def test_write_file_keeps_an_existing_files_crlf_line_endings(tmp_path):
    from backend.tools.write_file import WriteFileTool

    target = tmp_path / "windows.txt"
    target.write_bytes(b"one\r\ntwo\r\n")
    result = await WriteFileTool().execute({"file_path": "windows.txt", "content": "one\nTWO\nthree\n",
        "expected_hash": content_hash("one\ntwo\n")}, context=_context(tmp_path, []))
    assert not result.is_error, result.content
    assert target.read_bytes() == b"one\r\nTWO\r\nthree\r\n"
