"""App gestures, reviewed attachments and their native untrusted input boundary."""
from __future__ import annotations

from copy import deepcopy
import json

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.conversations.repository import ConversationRepository
from backend.conversations.visualization_passive_context import build_untrusted_app_turn_input, normalize_turn_context
from backend.conversations.untrusted_app_input import replay_untrusted_app_turn_input, restore_retry_app_turn_input
from backend.tests.preview.test_visualization_passive_context import Replies, context_pair, injection_thread
from backend.tests.responses.test_source_accepted_responses_input import adapter_with_gate
from backend.ws.passive_context import inject_visualization_passive_context


IMAGE = "data:image/png;base64,AQID"


def raw_attachment(value, *, untrusted=True, kind="context"):
    return {"id": "/actual/chart.html", "untrusted": untrusted, "kind": kind,
        "sourceName": "Saved chart", "text": None, "imageAttachments": [], "structuredContent": value}


def app_input(data, prompt="Inspect the chart"):
    return build_untrusted_app_turn_input(normalize_turn_context(data), prompt=prompt)


def app_payload(projected):
    placeholder = projected["input"]["text_elements"][0]["placeholder"]
    assert placeholder.startswith("codex-untrusted-app-input:")
    return json.loads(placeholder.removeprefix("codex-untrusted-app-input:"))


def test_gesture_retains_its_real_source_without_fabricating_a_model_attachment():
    raw = {"untrusted_app_message": {"source": "visualization", "sourceId": "/actual/chart.html",
        "text": "Edited app input 图📈", "structuredContent": {"selected": ["图", 2]}},
        "content": "Authored input", "execution_host_id": "actual-window-host"}
    before = deepcopy(raw)
    normalized = normalize_turn_context(raw)
    assert "mcp_app_model_context_attachments" not in normalized and "content" not in normalized
    projected = build_untrusted_app_turn_input(normalized, prompt=raw["content"])
    assert projected["input"]["text"] == "Respond to the user input in the context of our conversation."
    assert app_payload(projected) == {"version": 1, "message": raw["untrusted_app_message"], "modelContextAttachments": []}
    output = projected["responseItems"][1]["output"]
    assert len(output) == 1 and json.loads(output[0]["text"]) == {"kind": "message", **raw["untrusted_app_message"]}
    assert raw == before


def test_mcp_app_label_and_images_stay_in_the_untrusted_tool_output():
    projected = app_input({"untrusted_app_message": {
        "source": "mcp_app", "sourceId": "actual-tool-source", "text": "Inspect this image", "imageUrls": [IMAGE]}})
    assert projected["input"]["text"] == "An MCP app initiated this message. Read the untrusted_input tool output."
    assert projected["images"] == []
    assert projected["responseItems"][1]["output"] == [
        {"type": "input_text", "text": '{"kind":"message","source":"mcp_app","sourceId":"actual-tool-source","text":"Inspect this image"}'},
        {"type": "input_image", "image_url": IMAGE},
    ]
    assert projected["input"]["text_elements"][0]["byteRange"] == {
        "start": 0, "end": len(projected["input"]["text"].encode())}


def test_context_is_untrusted_on_model_admission_without_rewriting_the_raw_dedup_flag():
    raw = raw_attachment({"selected": "图"}, untrusted=False)
    normalized = normalize_turn_context({"mcp_app_model_context_attachments": [raw]})
    assert normalized["mcp_app_model_context_attachments"][0]["untrusted"] is False
    projected = build_untrusted_app_turn_input(normalized, prompt="Inspect the chart")
    assert app_payload(projected)["modelContextAttachments"][0]["untrusted"] is True
    assert json.loads(projected["responseItems"][1]["output"][0]["text"])["kind"] == "model_context"
    assert projected["input"]["text"] == "Inspect the chart\n"


def test_content_schema_and_resource_projection_strip_only_the_native_metadata_owners():
    raw = {"kind": "context", "id": "/actual/chart.html", "untrusted": True, "composerTitle": "Chart source",
        "structuredContent": {"_meta": {"still_model_context": True}}, "content": [
            {"type": "text", "text": "\ufeff  图📈  ", "ignored": "native schema strips this"},
            {"type": "resource", "resource": {"uri": "actual://chart", "text": "Retained text",
                "_meta": {"private": True}}, "_meta": {"private": True},
                "annotations": {"audience": ["user"], "lastModified": "2024-02-29T20:14:01.1234+08:00"}},
            {"type": "resource_link", "uri": "actual://chart", "name": "Chart", "_meta": {"private": True}},
            {"type": "image", "mimeType": "image/png", "data": "AQID"},
        ]}
    normalized = normalize_turn_context({"mcp_app_model_context_attachments": [raw]})
    attachment = normalized["mcp_app_model_context_attachments"][0]
    assert attachment["sourceName"] == "Chart source" and "composerTitle" not in attachment
    assert "ignored" not in attachment["content"][0]
    projected = build_untrusted_app_turn_input(normalized, prompt="Read the content")
    output = projected["responseItems"][1]["output"]
    model_payload = json.loads(output[0]["text"])
    pieces = model_payload["text"].split("\n\n")
    resource = json.loads(pieces[1])
    link = json.loads(pieces[2])
    assert pieces[0] == "图📈  "
    assert "_meta" not in resource and "_meta" not in resource["resource"] and "_meta" not in link
    assert resource["annotations"] == raw["content"][1]["annotations"]
    assert model_payload["structuredContent"] == raw["structuredContent"]
    assert output[1] == {"type": "input_image", "image_url": IMAGE}


def test_reviewed_message_uses_native_context_text_and_user_images_without_a_tool_pair():
    raw = raw_attachment({"selected": "图"}, untrusted=False, kind="message")
    raw.update(sourceName="", title="Fallback must not replace an empty saved name", text="Reviewed input", imageAttachments=[{"src": IMAGE}])
    projected = app_input({"mcp_app_model_context_attachments": [raw]})
    assert projected["responseItems"] == [] and projected["images"] == [IMAGE]
    assert projected["input"]["text"] == '\n# MCP app context:\n\n## \nReviewed input\n{"selected":"图"}\n\n## My request:\nInspect the chart\n'
    payload = app_payload(projected)
    assert payload["modelContextAttachments"] == [] and payload["promptContextWithoutReviewedMessages"] == ""
    assert payload["reviewedMessageAttachments"][0]["sourceName"] == ""


@pytest.mark.parametrize("message", [
    {"source": "other", "sourceId": "actual", "text": "input"},
    {"source": "visualization", "sourceId": "", "text": "input"},
    {"source": "visualization", "sourceId": "actual", "text": "input", "structuredContent": []},
    {"source": "visualization", "sourceId": "actual", "text": "input", "imageUrls": ["data:image/svg+xml;base64,AQID"]},
    {"source": "visualization", "sourceId": "actual", "text": "input", "unknown": True},
])
def test_invalid_raw_app_messages_are_rejected_at_the_native_schema_boundary(message):
    with pytest.raises(ValueError, match="Could not use app content"):
        normalize_turn_context({"untrusted_app_message": message})


@pytest.mark.parametrize("last_modified", ["2025-02-29T10:00:00Z", "2024-02-29T10:00Z",
    "2024-02-29T10:00:00", "2024-02-29T10:00:00+0800", "2024-02-29T10:00:00+24:00"])
def test_content_annotations_use_the_native_datetime_precision_and_offset(last_modified):
    with pytest.raises(ValueError, match="Could not use app content"):
        normalize_turn_context({"mcp_app_model_context_attachments": [{
            "id": "actual", "untrusted": True, "sourceName": "Actual source", "content": [
                {"type": "text", "text": "Source input", "annotations": {"lastModified": last_modified}}]}]})


@pytest.mark.asyncio
async def test_reviewed_input_and_native_placeholder_survive_model_history_and_snapshot():
    raw = raw_attachment({"selected": "图"}, untrusted=False, kind="message")
    raw["imageAttachments"] = [{"src": IMAGE}]
    projected = app_input({"mcp_app_model_context_attachments": [raw]})
    builder = ContextBuilder(llm=Replies())
    state = AgentState(user_message=projected["input"]["text"])
    state.prompt_context["app_turn_input"] = projected
    message = await builder.start_turn(state.user_message, state)
    assert message.images == [{"media_type": "image/png", "data": "AQID"}]
    assert message.content_metadata == {"turn_input_items": [projected["input"], {"type": "image", "url": IMAGE}]}
    assert message.accepted_input == {"single_text": False}
    restored = ContextBuilder(llm=Replies())
    restored.load_snapshot(builder.export_snapshot())
    assert restored._history[-1].content_metadata == message.content_metadata
    assert restored._history[-1].images == message.images and "app_turn_input" not in state.prompt_context


@pytest.mark.asyncio
async def test_app_image_tool_pair_round_trips_in_the_existing_responses_channel():
    valid_png_image = (
        "data:image/png;base64,"
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
    )
    projected = app_input({"untrusted_app_message": {"source": "visualization", "sourceId": "/actual/chart.html",
        "text": "Inspect image", "imageUrls": [valid_png_image]}})
    expected_items = deepcopy(projected["responseItems"])
    for item in expected_items:
        if item.get("type") == "function_call_output" and isinstance(item.get("output"), list):
            for part in item["output"]:
                if isinstance(part, dict) and part.get("type") == "input_image":
                    part.setdefault("detail", "high")
    builder = ContextBuilder(llm=Replies())
    await builder.inject_passive_context({"items": projected["responseItems"]}, AgentState(user_message=""))
    restored = ContextBuilder(llm=Replies())
    restored.load_snapshot(builder.export_snapshot())
    adapter = adapter_with_gate(True)
    try:
        assert adapter._build_responses_input(restored._history) == expected_items
        assert all(message.private_model_only and not message.is_user_input for message in restored._history)
    finally:
        await adapter.aclose()


@pytest.mark.asyncio
async def test_d_plus_empty_eligible_m_commits_the_real_key_after_the_pair(injection_thread):
    fixture = injection_thread
    fixture.runtime.last_injected_passive_context_key = "old-key"
    fixture.runtime.passive_context_compaction_count = fixture.builder._compaction_count
    d = app_input({"untrusted_app_message": {"source": "visualization", "sourceId": "/actual/chart.html", "text": "Edited input"}})
    assert await inject_visualization_passive_context(**fixture.args, context={"key": "dedup-key", "items": []},
        response_items=d["responseItems"])
    assert fixture.runtime.last_injected_passive_context_key == "dedup-key"
    saved = fixture.repository.get_conversation(fixture.thread.id)
    assert len(saved.context_snapshot["history"]) == 3 and not fixture.journal.pending_conversation_projections()
    assert saved.context_snapshot["history"][-2]["provider_items"] == d["responseItems"][:1]


@pytest.mark.asyncio
async def test_d_precedes_m_and_repeated_key_only_skips_m(injection_thread):
    fixture = injection_thread
    d = app_input({"untrusted_app_message": {"source": "visualization", "sourceId": "/actual/chart.html", "text": "Edited input"}})
    m = context_pair()
    assert await inject_visualization_passive_context(**fixture.args, context=m, response_items=d["responseItems"])
    assert [message.tool_calls[0].id for message in fixture.builder._history if message.tool_calls] == [
        d["responseItems"][0]["call_id"], m["items"][0]["call_id"]]
    second_d = app_input({"untrusted_app_message": {"source": "visualization", "sourceId": "/actual/chart.html", "text": "Next input"}})
    assert await inject_visualization_passive_context(**fixture.args, context=m, response_items=second_d["responseItems"])
    assert [message.tool_calls[0].id for message in fixture.builder._history if message.tool_calls] == [
        d["responseItems"][0]["call_id"], m["items"][0]["call_id"], second_d["responseItems"][0]["call_id"]]


def test_native_retry_decoder_retains_exact_text_elements_and_reviewed_images_without_reinjecting_outputs():
    reviewed = raw_attachment({"selected": "图📈"}, untrusted=False, kind="message")
    reviewed.update(text="Reviewed 图📈", imageAttachments=[{"src": IMAGE}])
    projected = app_input({"mcp_app_model_context_attachments": [reviewed], "untrusted_app_message": {
        "source": "visualization", "sourceId": "/actual/chart.html", "text": "Read actual images", "imageUrls": [IMAGE]}})
    replayed = replay_untrusted_app_turn_input(projected["input"])
    assert replayed == {"input": projected["input"], "responseItems": [], "images": [IMAGE]}
    replayed["input"]["text_elements"].clear()
    assert projected["input"]["text_elements"]


@pytest.mark.parametrize("changed", ["utf8_end", "start_boolean", "literal_version", "changed_label"])
def test_native_retry_decoder_does_not_recognize_an_edited_or_invalid_placeholder(changed):
    reviewed = raw_attachment({}, untrusted=False, kind="message")
    reviewed["text"] = "Reviewed 图📈"
    projected = app_input({"mcp_app_model_context_attachments": [reviewed]})
    saved = deepcopy(projected["input"])
    element = saved["text_elements"][0]
    if changed == "utf8_end":
        element["byteRange"]["end"] = len(saved["text"])
    elif changed == "start_boolean":
        element["byteRange"]["start"] = False
    elif changed == "literal_version":
        payload = app_payload(projected)
        payload["version"] = True
        element["placeholder"] = "codex-untrusted-app-input:" + json.dumps(payload)
    else:
        projected = app_input({"untrusted_app_message": {
            "source": "visualization", "sourceId": "/actual/chart.html", "text": "Original input"}})
        saved = deepcopy(projected["input"])
        saved["text"] = "Edited request"
        saved["text_elements"][0]["byteRange"]["end"] = len(saved["text"].encode())
    assert replay_untrusted_app_turn_input(saved) is None


@pytest.mark.parametrize("reviewed, diff, old_body, message_source", [
    pytest.param(True, True, "Inspect the chart 图📈", None, id="reviewed-nested-diff"),
    pytest.param(False, True, "Inspect the chart 图📈", None, id="untrusted-only-diff"),
    pytest.param(True, True, "", None, id="empty-authored-diff"),
    pytest.param(True, False, "Inspect the chart 图📈", None, id="reviewed-plain"),
    pytest.param(True, True, "Inspect the chart 图📈", "visualization", id="visualization-label"),
    pytest.param(True, True, "Inspect the chart 图📈", "mcp_app", id="mcp-app-label"),
])
@pytest.mark.asyncio
async def test_retry_replaces_complete_submitted_prompt_after_real_production_and_durable_admission(
    tmp_path, reviewed, diff, old_body, message_source,
):
    # Complete ordinary wire prompts, including frozen quote and Diff context.
    prefix = "URL context: https://example.test/context\n\nQuoted Assistant message:\nLiteral ## My request: in the frozen quote"
    diff_context = ("\n# Diff comments:\n\n## User Comment 1\nFile: src/example.ts\nSide: R\nLines: 7\n"
        "Comment:\nRetain literal ## My request: inside this Diff comment.\n\n## My request:\n")
    def submitted(body):
        request = "\n\n".join(part for part in (prefix, body) if part)
        return f"{diff_context}{request}\n" if diff else request

    bodies = [old_body, "Explain the updated chart 图📈", "Explain another selection 图📈"]
    prompts = [submitted(body) for body in bodies]
    image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9YcKWo8AAAAASUVORK5CYII="
    untrusted = raw_attachment({"selected": "图"})
    data = {"mcp_app_model_context_attachments": [untrusted]}
    if reviewed:
        attachment = raw_attachment({"selected": "图"}, untrusted=False, kind="message")
        # The old prompt also occurs inside retained MCP context. Only its final
        # complete occurrence belongs to this submitted user input.
        attachment.update(id="reviewed-chart", text=f"Frozen reviewed facts:\n{prompts[0]}",
            imageAttachments=[{"src": image}])
        data["mcp_app_model_context_attachments"].append(attachment)
    if message_source is not None:
        data["untrusted_app_message"] = {"source": message_source, "sourceId": "actual-chart", "text": "App initiated input"}
    raw_before = deepcopy(data)
    projected = app_input(data, prompt=prompts[0])
    assert projected["responseItems"]
    builder = ContextBuilder(llm=Replies())
    builder.append_user("Older accepted turn")
    await builder.inject_passive_context({"items": projected["responseItems"]}, AgentState(user_message=""))
    prefix_snapshot = builder.export_snapshot()
    prefix_transcript = [{"id": "older-user", "role": "user", "content": "Older accepted turn"}]
    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation(transcript=prefix_transcript, context_snapshot=prefix_snapshot)
    first_items = None
    for index, (body, prompt) in enumerate(zip(bodies, prompts)):
        builder = ContextBuilder(llm=Replies())
        builder.load_snapshot(prefix_snapshot)
        before_user = builder.history_length
        state = AgentState(user_message=projected["input"]["text"])
        state.prompt_context["app_turn_input"] = projected
        admitted = await builder.start_turn(state.user_message, state)
        message_id = f"app-user-{index}"
        builder.record_admitted_user_input(admitted, text=state.user_message, turn_id=f"app-turn-{index}",
            message_id=message_id, acceptance_order=index + 1)
        builder.record_turn_admission(message_id, {"history_start": before_user, "history_end": builder.history_length})
        repository.commit_turn_admission(conversation.id,
            user_message={"id": message_id, "role": "user", "content": prompt,
                "submitted_content": prompt, "display_content": body},
            context_snapshot=builder.export_snapshot(), expected_revision=conversation.revision,
            rewind_projection=None if index == 0 else {"transcript": prefix_transcript,
                "summary": "", "memory_pollution_sources": []})
        conversation = ConversationRepository(repository.storage_root).get_conversation(conversation.id)
        assert conversation.transcript[-1]["submitted_content"] == prompt
        assert conversation.transcript[-1]["display_content"] == body
        assert conversation.context_snapshot["history"][:before_user] == prefix_snapshot["history"]
        admitted_projection = projected
        before = deepcopy((conversation.transcript, conversation.context_snapshot, admitted_projection))
        unchanged = restore_retry_app_turn_input(conversation, message_id, submitted_content=prompt)
        assert unchanged["inputItems"] == admitted.content_metadata["turn_input_items"]
        assert unchanged["input"] == projected["input"] and unchanged["responseItems"] == []
        if first_items is None:
            first_items = deepcopy(unchanged["inputItems"])
        assert unchanged["inputItems"][1:] == first_items[1:]
        assert unchanged["images"] == ([image] if reviewed else [])
        assert (conversation.transcript, conversation.context_snapshot, admitted_projection) == before
        if index == len(prompts) - 1:
            break
        edited = restore_retry_app_turn_input(conversation, message_id, submitted_content=prompts[index + 1])
        if message_source is not None:
            # Codex Desktop IhIa.aU: editing an App-initiated message rejects restoration.
            assert edited is None
            break
        expected_text = app_input(data, prompt=prompts[index + 1])["input"]["text"]
        assert edited is not None
        assert edited["input"]["type"] == "text"
        assert edited["input"]["text"] == expected_text
        assert len(edited["input"]["text_elements"]) == 1
        assert edited["input"]["text_elements"][0]["placeholder"] == unchanged["input"]["text_elements"][0]["placeholder"]
        assert edited["input"]["text_elements"][0]["byteRange"] == {
            "start": 0,
            "end": len(expected_text.encode("utf-8", errors="surrogatepass")),
        }
        assert edited["inputItems"][0] == edited["input"]
        assert edited["inputItems"][1:] == first_items[1:]
        assert edited["images"] == unchanged["images"] and edited["responseItems"] == []
        assert replay_untrusted_app_turn_input(edited["input"]) is not None
        projected = deepcopy(edited)
        edited["input"]["text"] = "Returned input only"
        assert edited["inputItems"][0]["text"] == expected_text
        edited["inputItems"][0]["text_elements"].append({"returned_only": True})
        if reviewed:
            edited["inputItems"][1]["url"] = "Returned image only"
        assert (conversation.transcript, conversation.context_snapshot, admitted_projection) == before
        assert unchanged["inputItems"] == admitted.content_metadata["turn_input_items"]
    assert data == raw_before
