from __future__ import annotations

import asyncio
import base64
import hashlib
import json
from pathlib import Path
import re
from types import SimpleNamespace

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.attachments.store import AttachmentStore
from backend.config import TokenBudget
from backend.llm.base import LLMMessage
from backend.llm.capabilities import ProviderCapabilities
from backend.skills.executor import SkillExecutor
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager


PNG_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="


def _adapter(*, pdf=False, window=272_000):
    return SimpleNamespace(capabilities=ProviderCapabilities(vision=True, native_pdf=pdf, wire_api="responses" if pdf else "chat",
        context_window=window, context_window_source="declared-fixture", context_window_verified=True))


def _attachment(store, workspace, *, kind, content=""):
    native_data = PNG_DATA if kind == "image" else "aGVsbG8="
    ref = {"artifact_id": f"audit-{kind}", "file_name": f"audit.{kind}", "kind": kind,
           "media_type": "image/png" if kind == "image" else "application/pdf", "size_bytes": len(base64.b64decode(native_data))}
    store.save(artifact_id=ref["artifact_id"], content=content, native_data=native_data,
               metadata={"conversation_id": "audit", "workspace_root": str(workspace), "attachment": ref})
    return ref


def test_rejected_media_is_only_withheld_from_current_request_and_survives_restore(tmp_path):
    store = AttachmentStore(tmp_path / "attachments")
    refs = [_attachment(store, tmp_path, kind=kind) for kind in ["image", "document"]]
    llm = _adapter(pdf=True)
    builder = ContextBuilder(llm=llm, conversation_id="audit", workspace_root=tmp_path)
    builder._attachment_store = store
    builder._history_store.append(LLMMessage(role="user", content="inspect both", attachment_refs=refs))
    state = AgentState(user_message="inspect both", conversation_id="audit", workspace_root=tmp_path)
    asyncio.run(builder.build(state))
    assert builder.strip_historical_media(keep_recent_user_turns=0) == {"messages": 1, "images": 1, "documents": 1}
    projected = asyncio.run(builder.build(state))
    assert not any(m.images or m.documents for m in projected)
    from backend.agent.attachment_policy import build_attachment_input_plan

    retained = build_attachment_input_plan(refs, llm=llm, attachment_store=store,
        conversation_id="audit", workspace_root=str(tmp_path), retain_native_media=True)
    recovery = next(m.content for m in projected if "Original file paths:" in m.content)
    assert len(retained.retained_files) == 2
    assert all(item["path"] in recovery and Path(item["path"]).is_file() for item in retained.retained_files)
    assert "read_artifact" not in recovery
    assert builder._history[0].attachment_refs == refs
    assert len(builder._history[0].images) == len(builder._history[0].documents) == 1
    assert "media-size recovery" not in builder._history[0].content
    assert builder.strip_historical_media()["messages"] == 0

    restored = ContextBuilder(llm=_adapter(pdf=True), conversation_id="audit", workspace_root=tmp_path)
    restored._attachment_store = store
    restored.load_snapshot(builder.export_snapshot())
    messages = asyncio.run(restored.build(state))
    assert sum(len(m.images) for m in messages) == 1
    assert sum(len(m.documents) for m in messages) == 1
    builder.bind_llm(_adapter(pdf=True))
    assert any(m.images and m.documents for m in asyncio.run(builder.build(state)))


def test_pdf_budget_uses_sent_text_and_large_pdf_is_available_for_paged_read(tmp_path):
    store = AttachmentStore(tmp_path / "attachments")
    builder = ContextBuilder(llm=_adapter(), token_budget=TokenBudget(total=32768, response_reserve=4096),
                             conversation_id="audit", workspace_root=tmp_path)
    builder._attachment_store = store
    state = AgentState(user_message="inspect PDF", conversation_id="audit", workspace_root=tmp_path)
    text = "PDFCONTENT\n" * 16000
    ref = _attachment(store, tmp_path, kind="document", content=text)
    builder._history_store.append(LLMMessage(role="user", content="inspect PDF", attachment_refs=[ref]))
    messages = asyncio.run(builder.build(state))
    budget = builder.get_budget_snapshot(state, messages=messages)
    assert budget["used"] == sum(builder._estimate_history_message(m) for m in messages)
    assert budget["used"] < 32768 - 4096
    fallback = next(m.content for m in messages if "complete extracted PDF text exceeds" in m.content)
    text_path = Path(json.loads(re.search(r'Read the complete extracted text at ("[^"\n]+")', fallback).group(1)))
    assert text_path.read_text(encoding="utf-8") == text
    assert "read_artifact" not in fallback
    asyncio.run(_read_with_canonical_command(tmp_path, text_path, text))
    assert store.get("audit-document", conversation_id="audit", workspace_root=str(tmp_path)) == text
    assert builder._history[0].attachment_refs == [ref]

    # A smaller PDF is inlined, and its actual text is included in admission.
    _attachment(store, tmp_path, kind="document", content="PDFCONTENT\n" * 1000)
    messages = asyncio.run(builder.build(state))
    assert any("PDFCONTENT\\nPDFCONTENT" in m.content for m in messages)
    assert builder.get_budget_snapshot(state)["used"] == sum(builder._estimate_history_message(m) for m in messages)


def test_final_extension_input_is_counted_by_the_same_budget_contract():
    builder = ContextBuilder(llm=_adapter(window=32768), token_budget=TokenBudget(total=32768, response_reserve=4096))
    state = AgentState(user_message="hello")
    builder.append_user("hello")
    ordinary = asyncio.run(builder.build(state))
    assert not builder.needs_compaction(state, messages=ordinary)
    transformed = [*ordinary, LLMMessage(role="developer", content="hook output " * 16000)]
    assert builder.needs_compaction(state, messages=transformed)


def test_project_skill_catalog_uses_owned_snapshot_instead_of_global_executor(tmp_path, monkeypatch):
    roots = [tmp_path / "a", tmp_path / "b"]
    for name, root in zip(["audit-a", "audit-b"], roots):
        path = root / ".minicode" / "skills" / name / "SKILL.md"
        path.parent.mkdir(parents=True)
        path.write_text(f"---\nname: {name}\ndescription: {name} scoped skill\n---\n{name} instructions\n", encoding="utf-8")
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda self: [("workspace", self._project_root / ".minicode" / "skills")] if self._project_root else [])
    global_manager = SkillManager(SkillLoader())
    global_manager.discover()
    session_manager = SkillManager(SkillLoader(roots[0]))
    session_manager.discover()
    running = ContextBuilder(skill_executor=SkillExecutor(global_manager), skill_manager=session_manager, workspace_root=roots[0])
    before = running._build_skill_catalog()
    assert "audit-a" in before
    session_manager.set_project_root(roots[1])
    assert running._build_skill_catalog() == before
    assert [m.name for m in running.skill_manager.list_metas() if m.name.startswith("audit-")] == ["audit-a"]
    next_run = ContextBuilder(skill_manager=session_manager, workspace_root=roots[1])
    assert "audit-b" in next_run._build_skill_catalog()


async def _read_with_canonical_command(workspace, path, text):
    from backend.artifact.store import ArtifactStore
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.sandbox import SandboxPolicy
    from backend.terminal.manager import BackgroundCommandManager
    from backend.tests.support.native_command_harness import configure_command_context, execute_command
    from backend.tests.commands.test_yielding_commands import python_command
    from backend.tools.command_tool import ExecCommandTool

    artifacts = ArtifactStore(storage_dir=workspace / "command-artifacts")
    manager = BackgroundCommandManager(session_id="attachment-reader")
    tool = ExecCommandTool(artifacts, manager)
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=workspace,
        conversation_id="audit", session_id="attachment-reader", background_manager=manager)
    configure_command_context(tool, context, sandbox_policy=SandboxPolicy.bypass())
    try:
        result = await execute_command(tool, {"cmd": python_command(
            f"from pathlib import Path; import hashlib; print(hashlib.sha256(Path({str(path)!r}).read_bytes()).hexdigest())"
        ), "yield_time_ms": 1000}, context)
        assert not result.is_error, result.content
        assert hashlib.sha256(text.encode("utf-8")).hexdigest() in result.content
        assert context.tool_registry.get_tool("read_artifact") is None
    finally:
        await manager.shutdown()
        artifacts.shutdown()


def test_compaction_keeps_the_actual_unified_exec_session_for_canonical_polling(tmp_path):
    from backend.artifact.store import ArtifactStore
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.sandbox import SandboxPolicy
    from backend.terminal.manager import BackgroundCommandManager
    from backend.tests.support.native_command_harness import configure_command_context, execute_command
    from backend.tests.commands.test_yielding_commands import python_command
    from backend.tools.command_tool import ExecCommandTool
    from backend.tools.monitor_tool import WriteStdinTool

    async def scenario():
        artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
        manager = BackgroundCommandManager(session_id="compaction-session")
        command = ExecCommandTool(artifacts, manager)
        context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path,
            conversation_id="audit", session_id="compaction-session", background_manager=manager)
        configure_command_context(command, context, sandbox_policy=SandboxPolicy.bypass())
        context.tool_registry.register(WriteStdinTool())
        try:
            started = await execute_command(command, {"cmd": python_command(
                "import time; print('START', flush=True); time.sleep(1); print('RESTORED', flush=True)"
            ), "yield_time_ms": 1}, context)
            assert not started.is_error, started.content
            session_id = started.runtime_metadata["unified_exec_output"]["session_id"]
            builder = ContextBuilder(conversation_id="audit", workspace_root=tmp_path)
            builder.bind_background_commands(manager)
            state = AgentState(user_message="continue", conversation_id="audit", workspace_root=tmp_path)
            [checkpoint] = builder._post_compaction_commands(state)
            assert checkpoint["session_id"] == session_id
            assert "next_cursor" not in checkpoint
            blocks = "\n".join(builder._post_compaction_structured_state_blocks(state))
            assert "write_stdin" in blocks and "use monitor" not in blocks
            assert context.tool_registry.get_tool("monitor") is None
            completed = await context.tool_registry.get_tool("write_stdin").execute(
                {"session_id": checkpoint["session_id"], "chars": ""}, context)
            assert not completed.is_error, completed.content
            assert "RESTORED" in completed.content
            assert completed.runtime_metadata["unified_exec_output"]["exit_code"] == 0
            foreign = AgentState(user_message="continue", conversation_id="foreign", workspace_root=tmp_path)
            assert builder._post_compaction_commands(foreign) is None
        finally:
            await manager.shutdown()
            artifacts.shutdown()

    asyncio.run(scenario())
