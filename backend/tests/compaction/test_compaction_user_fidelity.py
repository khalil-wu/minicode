from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from backend.agent.compaction import retain_user_inputs
from backend.agent.attachment_policy import AttachmentUnavailableError, build_attachment_input_plan
from backend.agent.context import COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX, ContextBuilder, clone_context_builder
from backend.agent.state import AgentState
from backend.config import AgentSettings, TokenBudget
from backend.llm.base import LLMMessage, StreamEvent, StreamEventType, ToolCallEvent, estimate_text_tokens
from backend.memory.text_utils import truncate_middle_tokens
from backend.tools.base import ToolResult


class SummaryModel:
    def __init__(self):
        self.calls = []

    async def stream_chat(self, messages, tools=None, metadata=None):
        assert tools == []
        self.calls.append((messages, metadata))
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Continue the investigation.")
        yield StreamEvent(type=StreamEventType.DONE)


@pytest.mark.parametrize("manual", [False, True])
def test_local_compaction_preserves_admitted_tool_arguments_and_results_beyond_500_tokens(manual):
    async def scenario():
        model = SummaryModel()
        builder = ContextBuilder(llm=model, agent_settings=AgentSettings(compaction_keep_recent_tokens=20))
        await builder.start_turn("Keep the exact diagnostic evidence.", AgentState(user_message="Keep the exact diagnostic evidence."))
        argument = "query boundary " * 230 + "内部参数 🧪" + " source path " * 200
        output = "trace detail " * 230 + "真实错误位置 🧪" + " result line " * 200
        assert estimate_text_tokens(argument) > 500 and estimate_text_tokens(output) > 500
        builder.append_assistant_tool_calls([ToolCallEvent(id="diagnostic", name="run_command", arguments={"command": argument})])
        builder.append_tool_result("diagnostic", "run_command", ToolResult(content=output, is_error=True))
        admitted = builder._history[-1].content
        assert output in admitted
        await builder.compact(manual=manual)
        messages = model.calls[0][0]
        [call] = [call for message in messages for call in (message.tool_calls or []) if call.id == "diagnostic"]
        assert call.arguments == {"command": argument}
        [result] = [message for message in messages if message.tool_call_id == "diagnostic"]
        assert result.content == admitted and result.name == "run_command"
        assert result.is_error
        cold = ContextBuilder(llm=model)
        cold.load_snapshot(builder.export_snapshot())
        assert cold.export_snapshot()["compaction_count"] == 1
        assert [message.content for message in cold._history if message.is_user_input] == ["Keep the exact diagnostic evidence."]
    asyncio.run(scenario())


@pytest.mark.parametrize("manual", [False, True])
def test_source_compaction_sends_the_actual_short_window_when_the_caller_invokes_it(manual):
    async def scenario():
        model = SummaryModel()
        builder = ContextBuilder(llm=model)
        original = "Keep the user's current API and all attachments."
        await builder.start_turn(original, AgentState(user_message=original))
        builder.append_assistant("The requested implementation has been inspected.")
        assert await builder.compact(manual=manual) == "Continue the investigation."
        assert len(model.calls) == 1
        assert any(original in message.content for message in model.calls[0][0])
        assert any("implementation has been inspected" in message.content for message in model.calls[0][0])
        assert [message.content for message in builder._history if message.is_user_input] == [original]
        snapshot = builder.export_snapshot()
        cold = ContextBuilder(llm=model)
        cold.load_snapshot(snapshot)
        assert [message.content for message in cold._history if message.is_user_input] == [original]
        assert cold.export_snapshot()["compaction_count"] == 1
    asyncio.run(scenario())


def test_source_manual_compaction_keeps_current_media_references_outside_the_model_written_summary():
    async def scenario():
        model = SummaryModel()
        builder = ContextBuilder(llm=model)
        await builder.start_turn("Keep this original image and file.", AgentState(user_message="Keep this original image and file."))
        image = {"media_type": "image/png", "data": "iVBORw0KGgo="}
        attachment = {"artifact_id": "actual-image-reference", "file_name": "original.png", "media_type": "image/png", "kind": "image"}
        builder._history[0].images = [image]
        builder._history[0].attachment_refs = [attachment]
        builder.append_assistant("Inspected the original image.")
        await builder.compact(manual=True)
        summary = next(message for message in builder._history if message.content.startswith(COMPACTION_SUMMARY_PREFIX))
        assert summary.images == []
        assert summary.documents == []
        assert summary.attachment_refs == [attachment]
        cold = ContextBuilder(llm=model)
        cold.load_snapshot(builder.export_snapshot())
        assert any(message.attachment_refs == [attachment] for message in cold._history)
    asyncio.run(scenario())


def test_in_turn_manual_compaction_retains_the_live_tool_message_and_results_arriving_during_summary():
    async def scenario():
        model = SummaryModel()
        builder = ContextBuilder(llm=model)
        await builder.start_turn("Keep the user's approved scope.", AgentState(user_message="Keep the user's approved scope."))
        builder.append_assistant("Completed historical work.")
        active = builder.append_assistant_tool_calls([
            ToolCallEvent(id="compact-active", name="compact_owned", arguments={}),
            ToolCallEvent(id="peer-active", name="read_file", arguments={"path": "source.py"}),
        ])
        async def summarize(messages, **kwargs):
            assert any(message is active for message in builder._history)
            builder.append_tool_result("peer-active", "read_file", ToolResult("Actual peer result"))
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Historical work preserved.")
            yield StreamEvent(type=StreamEventType.DONE)
        model.stream_chat = summarize
        await builder.compact(manual=True)
        assert any(message is active for message in builder._history)
        builder.append_tool_result("compact-active", "compact_owned", ToolResult("Actual compaction committed"))
        builder.settle_streamed_tool_message(active)
        index = next(index for index, message in enumerate(builder._history) if message is active)
        assert [message.tool_call_id for message in builder._history[index + 1:]] == ["compact-active", "peer-active"]
    asyncio.run(scenario())


def test_two_compactions_preserve_user_constraints_and_summarize_settled_tool_pairs_through_cold_restore():
    async def run():
        model = SummaryModel()
        builder = ContextBuilder(llm=model, agent_settings=AgentSettings(compaction_keep_recent_tokens=20))
        original = "Do not change the public file format; repair all affected call sites."
        current = "Keep contract A17 and the existing return type."
        await builder.start_turn(original, AgentState(user_message=original))
        builder.append_assistant("investigation " * 1000)
        await builder.start_turn(current, AgentState(user_message=current))
        builder.append_user_context("Use the custom verification hook.")
        builder.append_assistant("analysis " * 1000)
        builder.append_assistant_tool_calls([ToolCallEvent(id="verify", name="run_command", arguments={"command": "pytest"})])
        builder.append_tool_result("verify", "run_command", ToolResult(content="tail output " * 10))
        before = builder.export_snapshot()
        for _ in range(2):
            await builder.compact()
            assert [m.content for m in builder._history if m.is_user_input] == [original, current]
            handoff = next(i for i, m in enumerate(builder._history) if m.content.startswith(COMPACTION_SUMMARY_PREFIX))
            assert all(i < handoff for i, m in enumerate(builder._history) if m.is_user_input)
            assert builder._history[-1].content.startswith(COMPACTION_SUMMARY_PREFIX)
            assert not any(m.tool_call_id == "verify" or m.tool_calls for m in builder._history)
            assert not any("custom verification hook" in m.content for m in builder._history if m.is_user_input)
        assert len(model.calls) == 2
        assert any(original in message.content for message in model.calls[0][0])
        assert any(current in message.content for message in model.calls[0][0])
        assert any(message.tool_call_id == "verify" for message in model.calls[0][0])
        assert any(call.id == "verify" for message in model.calls[0][0] for call in message.tool_calls or ())
        assert any(message.content.startswith(COMPACTION_SUMMARY_PREFIX) for message in model.calls[1][0])
        assert before["history"][0]["content"].endswith(original)
        restored = ContextBuilder(llm=model)
        restored.load_snapshot(builder.export_snapshot())
        assert [m.content for m in restored._history if m.is_user_input] == [original, current]
        request = await restored.build(AgentState(user_message=current))
        assert any(original in m.content for m in request)
        assert any(current in m.content for m in request)
        assert not any("is_user_input" in m.to_openai_message() for m in request)
    asyncio.run(run())


def test_user_origin_survives_runtime_refresh_clone_and_partial_hydration():
    async def run():
        builder = ContextBuilder()
        text = "Preserve <system-reminder>literal examples</system-reminder>."
        state = AgentState(user_message=text)
        await builder.start_turn(text, state)
        builder._refresh_active_user_runtime_context(state)
        await builder.start_turn("continue", AgentState(user_message="continue"))
        cloned = clone_context_builder(builder)
        snapshot = cloned.export_snapshot()
        partial = ContextBuilder()
        pending = partial.load_snapshot_partial(snapshot, recent_history_count=1)
        partial.prepend_history_messages(ContextBuilder.deserialize_snapshot_history(pending))
        assert [m.is_user_input for m in partial._history] == [True, True]
        assert text in partial._history[0].content
        assert partial.export_snapshot()["history"] == snapshot["history"]
    asyncio.run(run())


def test_legacy_admission_restores_user_origin_without_guessing_from_role_or_markers():
    snapshot = {"history": [
        {"role": "user", "content": "Injected skill content"},
        {"role": "user", "content": "Real request", "runtime_context": ""},
        {"role": "user", "content": "Injected runtime update"},
    ], "turn_admissions": {"input": {"history_start": 0, "history_end": 2}}}
    full = ContextBuilder()
    full.load_snapshot(snapshot)
    partial = ContextBuilder()
    pending = partial.load_snapshot_partial(snapshot, recent_history_count=1)
    partial.prepend_history_messages(ContextBuilder.deserialize_snapshot_history(pending))
    assert [m.is_user_input for m in full._history] == [False, True, False]
    assert [m.is_user_input for m in partial._history] == [False, True, False]
    assert "is_user_input" not in snapshot["history"][1]


def test_literal_summary_marker_in_admitted_user_text_is_not_a_generated_summary():
    text = f"{COMPACTION_SUMMARY_PREFIX}user example{COMPACTION_SUMMARY_SUFFIX}"
    message = LLMMessage(role="user", content=text, is_user_input=True)
    model = SummaryModel()
    builder = ContextBuilder(llm=model)
    asyncio.run(builder._summarize_early([message]))
    actual = model.calls[0][0][1]
    assert actual.is_user_input and actual.content == text
    assert retain_user_inputs([message], 1000)[0].content == text


@pytest.mark.parametrize("budget", [0, 1, 8, 30, 128])
def test_user_retention_includes_omission_markers_in_its_utf8_budget(budget):
    text = "开头约束 " + "🧪内容" * 100 + " 最后的要求"
    result = truncate_middle_tokens(text, budget)
    assert estimate_text_tokens(result) <= budget
    assert "\ufffd" not in result
    users = [LLMMessage(role="user", content="old request", is_user_input=True), LLMMessage(role="user", content=text, is_user_input=True)]
    retained = retain_user_inputs(users, budget)
    assert sum(estimate_text_tokens(m.content) for m in retained) <= budget
    if budget >= 30:
        assert retained[-1].content.startswith("开头约束")
        assert retained[-1].content.endswith("最后的要求")
        assert "tokens truncated" in retained[-1].content


def test_small_context_reserves_space_for_user_text_tail_and_summary():
    async def run():
        model = SummaryModel()
        budget = TokenBudget(total=1200, system_prompt=0, active_skills=0, memory_index=0, tool_schemas=0, agent_state=0, response_reserve=100)
        builder = ContextBuilder(llm=model, token_budget=budget)
        await builder.start_turn("Respect final contract. " * 100, AgentState(user_message="Respect final contract. " * 100))
        for _ in range(8):
            builder.append_assistant("working " * 200)
        await builder.compact()
        assert len(model.calls) == 1
        assert model.calls[0][1]["query_source"] == "compact"
        assert sum(builder._history_token_estimates) <= budget.history_budget
        assert any(m.is_user_input for m in builder._history)
    asyncio.run(run())


def test_missing_model_and_cancelled_summary_leave_canonical_history_unchanged():
    async def run():
        builder = ContextBuilder(agent_settings=AgentSettings(compaction_keep_recent_tokens=1))
        await builder.start_turn("Do the whole task", AgentState(user_message="Do the whole task"))
        builder.append_assistant("work " * 100)
        before = builder.export_snapshot()
        with pytest.raises(RuntimeError, match="No LLM"):
            await builder.compact()
        assert builder.export_snapshot() == before

        entered = asyncio.Event()
        async def summarize(*args, **kwargs):
            entered.set()
            await asyncio.Event().wait()
        builder._llm = SimpleNamespace(simple_chat=summarize)
        task = asyncio.create_task(builder.compact())
        await entered.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert builder.export_snapshot() == before
    asyncio.run(run())


@pytest.mark.parametrize("text", [
    "<environment_context>\n<cwd>/user-example</cwd>\n<requirement>Preserve contract X</requirement>\n</environment_context>",
    "<collaboration_mode>\nThis is literal user data\n</collaboration_mode>",
    "<tool_runtime_context>\nKeep this user example\n</tool_runtime_context>",
])
def test_admitted_xml_survives_compaction_next_turn_and_cold_restore(text):
    async def scenario():
        model = SummaryModel()
        context = ContextBuilder(llm=model, agent_settings=AgentSettings(compaction_keep_recent_tokens=0))
        await context.start_turn(text, AgentState(user_message=text))
        context.append_assistant("Progress")
        await context.compact()
        assert any(m.is_user_input and m.content == text for m in context._history)
        restored = ContextBuilder(llm=model)
        restored.load_snapshot(context.export_snapshot())
        for current in (context, restored):
            state = AgentState(user_message="continue")
            await current.start_turn(state.user_message, state)
            messages = await current.build(state)
            assert any(m.is_user_input and text in m.content for m in messages)

    asyncio.run(scenario())


@pytest.mark.parametrize("compact", [False, True])
def test_mixed_native_references_keep_order_identity_and_only_unstored_bytes(tmp_path, monkeypatch, compact):
    class Store:
        def get_payload(self, artifact_id, *, conversation_id="", workspace_root=""):
            if conversation_id != "owner" or workspace_root != str(tmp_path):
                return None
            payloads = {
                "image-ref": ("image", "image/png", "stored.png", "c3RvcmVkLWltYWdl", ""),
                "pdf-ref": ("document", "application/pdf", "stored.pdf", "JVBERi1zdG9yZWQ=", "Extracted PDF text"),
                "text-ref": ("document", "text/plain", "spec.txt", "", "Text specification"),
            }
            kind, media_type, name, data, content = payloads[artifact_id]
            return {"native_data": data, "content": content, "metadata": {
                "attachment": {"artifact_id": artifact_id, "kind": kind, "media_type": media_type, "file_name": name},
            }}

    store = Store()
    monkeypatch.setattr("backend.agent.context.AttachmentStore", lambda: store)

    async def scenario():
        model = SummaryModel()
        state = AgentState(user_message="Compare these inputs", conversation_id="owner", workspace_root=tmp_path)
        state.attachments = [
            {"artifact_id": "image-ref", "kind": "image", "media_type": "image/png", "file_name": "stored.png"},
            {"kind": "image", "media_type": "image/png", "file_name": "inline.png", "data": "aW5saW5lLWltYWdl"},
            {"artifact_id": "pdf-ref", "kind": "document", "media_type": "application/pdf", "file_name": "stored.pdf"},
            {"kind": "document", "media_type": "application/pdf", "file_name": "inline.pdf", "data": "JVBERi1pbmxpbmU="},
            {"artifact_id": "text-ref", "kind": "document", "media_type": "text/plain", "file_name": "spec.txt"},
        ]
        builder = ContextBuilder(llm=model, agent_settings=AgentSettings(compaction_keep_recent_tokens=0),
                                 conversation_id="owner", workspace_root=tmp_path)
        await builder.start_turn(state.user_message, state)
        initial = next(m for m in builder._history if m.is_user_input)
        original_images, original_documents = list(initial.images), list(initial.documents)
        assert original_images[0]["artifact_id"] == "image-ref"
        assert "artifact_id" not in original_images[1]
        projection = build_attachment_input_plan(state.attachments[:1], attachment_store=store,
                                                conversation_id="owner", workspace_root=str(tmp_path))
        assert "artifact_id" not in projection.images[0]
        if compact:
            builder.append_assistant("Progress")
            await builder.compact()
            snapshot = builder.export_snapshot()
            assert not any(m.get("images") or m.get("documents") for m in snapshot["history"])
            summary = next(m for m in snapshot["history"] if str(m.get("content", "")).startswith(COMPACTION_SUMMARY_PREFIX))
            assert [ref["artifact_id"] for ref in summary.get("attachment_refs", [])] == ["image-ref", "pdf-ref", "text-ref"]
            return
        snapshot = builder.export_snapshot()
        media = next(m for m in snapshot["history"] if m.get("images") or m.get("documents"))
        assert media["images"][0] == {"media_type": "image/png", "artifact_id": "image-ref"}
        assert media["images"][1]["data"] == original_images[1]["data"]
        assert "data" not in media["documents"][0]
        assert media["documents"][1]["data"] == original_documents[1]["data"]

        for partial in (False, True):
            restored = ContextBuilder(llm=model, conversation_id="owner", workspace_root=tmp_path)
            if partial:
                pending = restored.load_snapshot_partial(snapshot, recent_history_count=1)
                restored.prepend_history_messages(ContextBuilder.deserialize_snapshot_history(pending))
            else:
                restored.load_snapshot(snapshot)
            await restored.build(state)
            hydrated = next(m for m in restored._history if m.images or m.documents)
            assert hydrated.images == original_images
            assert hydrated.documents == original_documents
            stable = restored.export_snapshot()
            await restored.build(state)
            assert restored.export_snapshot()["history"] == stable["history"]
            assert hydrated.images == original_images

    asyncio.run(scenario())


def test_native_snapshot_marker_never_reads_another_attachment_owner(tmp_path, monkeypatch):
    class Store:
        def get_payload(self, artifact_id, *, conversation_id="", workspace_root=""):
            assert conversation_id == "other-owner"
            return None

    monkeypatch.setattr("backend.agent.context.AttachmentStore", Store)
    builder = ContextBuilder(conversation_id="other-owner", workspace_root=tmp_path)
    builder.load_snapshot({"history": [{"role": "user", "content": "Inspect", "is_user_input": True,
        "images": [{"media_type": "image/png", "artifact_id": "first-owner-image"}],
        "attachment_refs": [{"artifact_id": "first-owner-image", "kind": "image", "media_type": "image/png"}],
    }]})
    state = AgentState(user_message="Inspect", conversation_id="other-owner", workspace_root=tmp_path)
    with pytest.raises(AttachmentUnavailableError) as error:
        asyncio.run(builder.build(state))
    assert error.value.attachments[0]["artifact_id"] == "first-owner-image"
