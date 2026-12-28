from __future__ import annotations

from copy import deepcopy
from dataclasses import replace
import hashlib
import json
from pathlib import Path

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.query_engine import AgentSession
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, LLMSettings, PermissionSettings, TokenBudget
from backend.llm.base import LLMMessage, StreamEventType, ToolCallEvent
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.provider_contracts import ModelDefinition
from backend.permissions.checker import PermissionChecker
from backend.tests.code_execution.test_code_execution import run_model
from backend.tests.protocol.test_monitor_output_projection_chain import model_receiver
from backend.tools.base import ToolResult
from backend.tools.code_execution import ToolExecTool, ToolWaitTool
from backend.tools.registry import ToolRegistry
from backend.tools.tool_search import ToolSearchTool


PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jVZkAAAAASUVORK5CYII="
IMAGE_URL = "data:image/png;base64," + PNG
UNSUPPORTED = "image content omitted because you do not support image input"
FIELDS = ("code_mode_output", "mcp_output", "history_notes_output", "native_tool_output")


class ObservedToolExec(ToolExecTool):
    def __init__(self):
        self.results = []

    async def execute(self, args, context=None):
        result = await super().execute(args, context)
        self.results.append(result)
        return result


def settings_for(base, ability):
    modalities = {"text": ("text",), "image": ("text", "image"), "unknown": ()}[ability]
    return replace(base, model="typed-" + ability, input_modalities=modalities,
        supports_custom_tools=False, responses_websocket=False, native_compaction=False)


def native_body():
    return [{"type": "input_text", "text": "before"},
        {"type": "input_image", "image_url": IMAGE_URL, "detail": "high"},
        {"type": "input_text", "text": "after"}]


def output_for(request, call_id):
    return next(item["output"] for item in request["input"]
        if item.get("type") == "function_call_output" and item.get("call_id") == call_id)


def snapshot_tool(snapshot, call_id):
    return next(item for item in snapshot["history"] if item.get("tool_call_id") == call_id)


def sha(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def assert_projection(output, ability, *, has_image=True):
    images = [item for item in output if item.get("type") == "input_image"]
    placeholders = [item for item in output if item == {"type": "input_text", "text": UNSUPPORTED}]
    assert len(images) == int(has_image and ability != "text")
    assert len(placeholders) == int(has_image and ability == "text")
    if has_image:
        before = next(i for i, item in enumerate(output) if item.get("text") == "before")
        after = next(i for i, item in enumerate(output) if item.get("text") == "after")
        selected = images or placeholders
        assert before < output.index(selected[0]) < after
        if ability == "text":
            assert IMAGE_URL not in json.dumps(output)


async def request_history(root, builder, state, receiver_base, requests, call_id, abilities):
    records = []
    for index, ability in enumerate(abilities):
        adapter = OpenAIAdapter(settings_for(receiver_base, ability))
        try:
            builder.bind_llm(adapter)
            rendered = await builder.build(state, allow_time_based_microcompact=False)
            message = next(item for item in rendered if item.tool_call_id == call_id)
            awaitable = [event async for event in adapter.stream_chat(rendered)]
            assert any(event.type == StreamEventType.DONE for event in awaitable)
            output = output_for(requests[-1], call_id)
            records.append({"ability": ability, "requestIndex": len(requests) - 1,
                "output": output, "isError": message.is_error,
                "toolCallId": message.tool_call_id, "messageName": message.name})
        finally:
            await adapter.aclose()
    (root / "request-projections.json").write_text(json.dumps(records, ensure_ascii=False, indent=2))
    return records


@pytest.mark.asyncio
@pytest.mark.parametrize("ability", ["text", "image", "unknown"])
@pytest.mark.parametrize("kind", ["image", "text", "empty"])
async def test_real_code_mode_query_chain_keeps_canonical_pixels_across_capabilities_and_cold_restore(tmp_path, ability, kind):
    source = 'text("before");image(' + json.dumps(IMAGE_URL) + ');text("after");' if kind == "image" else 'text("before");text("after");' if kind == "text" else "void 0;"
    call = ToolCallEvent(id="typed-cell", name="tool_exec", arguments={"code": source, "yield_time_ms": 10000})
    observed = ObservedToolExec()
    registry = ToolRegistry()
    for tool in [observed, ToolWaitTool()]:
        registry.register(tool)
    registry.register(ToolSearchTool(registry))
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    adapter = None
    try:
        async with model_receiver(tmp_path / "wire", [call]) as (_, receiver, requests, errors):
            settings = settings_for(receiver._settings, ability)
            adapter = OpenAIAdapter(settings)
            budget = TokenBudget(total=96000, response_reserve=4096)
            builder = ContextBuilder(llm=adapter, workspace_root=tmp_path, conversation_id="code-conv", token_budget=budget)
            session = AgentSession(llm=adapter, tool_registry=registry, artifact_store=store, owns_artifact_store=False,
                permission_checker=PermissionChecker(PermissionSettings(require_confirm=[], require_diff_review=[]), tmp_path),
                agent_settings=AgentSettings(code_mode_only=True), token_budget=budget, context_builder=builder)
            info = ModelDefinition(provider="custom", id=settings.model, name="Typed input fixture", api="openai-responses",
                base_url=settings.base_url, input=settings.input_modalities, supports_custom_tools=False)
            state, builder, journal, events, run_context = await run_model(tmp_path, adapter, context=builder,
                session=session, model_info=info, code_mode_only=True)
            (tmp_path / "query-events.json").write_text(json.dumps(
                [{"type": event.type, "data": event.data} for event in events], ensure_ascii=False, default=str, indent=2))
            assert state.terminal_status == "completed", state.stopped_reason
            assert len(observed.results) == 1 and len(requests) == 2 and not errors
            producer = observed.results[0]
            canonical = next(message for message in builder._history if message.tool_call_id == call.id)
            original = deepcopy(canonical.code_mode_output)
            original_sha = sha(original)
            snapshot = builder.export_snapshot()
            (tmp_path / "snapshot.json").write_text(json.dumps(snapshot, ensure_ascii=False, indent=2))
            (tmp_path / "producer-native.json").write_text(json.dumps(producer.code_mode_output, ensure_ascii=False, indent=2))
            artifact_records = []
            for image in producer.images:
                owner = {"conversation_id": "code-conv", "workspace_root": tmp_path}
                data = store.get(image["artifact_id"], **owner)
                meta = store.get_meta(image["artifact_id"], **owner)
                artifact_records.append({"artifactId": image["artifact_id"], "data": data,
                    "mediaType": meta.media_type, "kind": meta.type})
            rounds = await request_history(tmp_path, builder, state, receiver._settings, requests, call.id,
                ["text", "image", "unknown", "text", "image"])
            cold_records = []
            for selected in ["text", "image", "unknown"]:
                cold_root = tmp_path / ("cold-" + selected)
                cold_root.mkdir()
                cold = ContextBuilder(workspace_root=tmp_path, conversation_id="code-conv", token_budget=budget)
                cold.load_snapshot(json.loads((tmp_path / "snapshot.json").read_text()))
                cold_records.extend(await request_history(cold_root, cold, state, receiver._settings, requests, call.id, [selected]))
                assert sha(next(item.code_mode_output for item in cold._history if item.tool_call_id == call.id)) == original_sha
            audit = {"ability": ability, "kind": kind, "source": source, "firstToolOutput": output_for(requests[1], call.id),
                "canonicalOutput": original, "canonicalImages": canonical.images, "producerImages": producer.images,
                "canonicalShaBefore": original_sha, "canonicalShaAfter": sha(canonical.code_mode_output),
                "snapshotShaAfter": sha(builder.export_snapshot()), "snapshotShaBefore": sha(snapshot),
                "artifactRecords": artifact_records, "rounds": rounds, "cold": cold_records,
                "runtimeCodeExecutionClosed": run_context.code_execution is None or run_context.code_execution._closed,
                "journalToolOutputs": [entry.get("code_mode_output") for entry in journal.reconstruct_history() if entry.get("name") == "tool_exec"],
                "requests": len(requests), "errors": errors}
            (tmp_path / "observations.json").write_text(json.dumps(audit, ensure_ascii=False, default=str, indent=2))
            assert canonical.images == [] and original == producer.code_mode_output
            assert audit["canonicalShaBefore"] == audit["canonicalShaAfter"]
            assert sha(snapshot_tool(snapshot, call.id)) == sha(snapshot_tool(builder.export_snapshot(), call.id))
            assert len(artifact_records) == int(kind == "image")
            if kind == "image":
                assert artifact_records[0]["data"] == PNG and artifact_records[0]["mediaType"] == "image/png"
            assert_projection(audit["firstToolOutput"], ability, has_image=kind == "image")
            for record in rounds + cold_records:
                assert record["toolCallId"] == call.id and record["messageName"] == "tool_exec"
                assert_projection(record["output"], record["ability"], has_image=kind == "image")
            assert not errors
    finally:
        if adapter is not None:
            await adapter.aclose()
        await store.aclose()
        (tmp_path / "owner-cleanup.json").write_text(json.dumps({"adapterClosed": True, "artifactStoreClosed": True}))


@pytest.mark.asyncio
@pytest.mark.parametrize("field", FIELDS)
@pytest.mark.parametrize("ability", ["text", "image", "unknown"])
async def test_sdk_typed_results_use_real_context_projection_without_mutating_history(tmp_path, field, ability):
    async with model_receiver(tmp_path / "wire") as (_, receiver, requests, errors):
        adapter = OpenAIAdapter(settings_for(receiver._settings, ability))
        try:
            builder = ContextBuilder(llm=adapter, workspace_root=tmp_path, conversation_id="sdk-owner",
                token_budget=TokenBudget(total=96000, response_reserve=4096))
            state = AgentState(user_message="Inspect the accepted SDK result", conversation_id="sdk-owner", workspace_root=tmp_path)
            call = ToolCallEvent(id="sdk-call", name="sdk_tool", arguments={})
            builder.append_user(state.user_message)
            builder.append_assistant_tool_calls([call])
            body = native_body()
            if field == "mcp_output":
                result = ToolResult("SDK display", is_error=True, mcp_result={"content": [
                    {"type": "text", "text": "before"}, {"type": "image", "mimeType": "image/png", "data": PNG},
                    {"type": "text", "text": "after"}], "isError": True})
            else:
                result = ToolResult("SDK display", is_error=True, **{field: body})
            builder.append_tool_result(call.id, call.name, result, conversation_id="sdk-owner", workspace_root=tmp_path)
            canonical = next(item for item in builder._history if item.tool_call_id == call.id)
            before = deepcopy(getattr(canonical, field))
            snapshot = builder.export_snapshot()
            (tmp_path / "snapshot.json").write_text(json.dumps(snapshot, ensure_ascii=False, indent=2))
            records = await request_history(tmp_path, builder, state, receiver._settings, requests, call.id, [ability])
            cold = ContextBuilder(workspace_root=tmp_path, conversation_id="sdk-owner", token_budget=TokenBudget(total=96000, response_reserve=4096))
            cold.load_snapshot(json.loads((tmp_path / "snapshot.json").read_text()))
            cold_root = tmp_path / "cold"
            cold_root.mkdir()
            records += await request_history(cold_root, cold, state, receiver._settings, requests, call.id, [ability])
            audit = {"field": field, "ability": ability, "canonicalBefore": before, "canonicalAfter": getattr(canonical, field),
                "resultBodyAfter": getattr(result, field, None), "isErrorBefore": canonical.is_error,
                "isErrorAfter": canonical.is_error, "records": records,
                "snapshotShaBefore": sha(snapshot), "snapshotShaAfter": sha(builder.export_snapshot()),
                "boundary": "Controlled SDK ToolResult admission through real append_tool_result/context/adapter/HTTP/cold; not a claimed live MCP, history-notes or Node producer."}
            (tmp_path / "observations.json").write_text(json.dumps(audit, ensure_ascii=False, indent=2))
            assert getattr(canonical, field) == before
            assert sha(snapshot_tool(snapshot, call.id)) == sha(snapshot_tool(builder.export_snapshot(), call.id))
            for record in records:
                assert record["isError"] is True and record["toolCallId"] == call.id and record["messageName"] == call.name
                assert_projection(record["output"], ability)
            assert not errors
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("field", [*FIELDS, "images"])
@pytest.mark.parametrize("ability", ["text", "image", "unknown"])
async def test_direct_adapter_rejects_unsupported_typed_or_ordinary_images_before_http(tmp_path, field, ability):
    async with model_receiver(tmp_path / "wire") as (_, receiver, requests, errors):
        adapter = OpenAIAdapter(settings_for(receiver._settings, ability))
        try:
            call = ToolCallEvent(id="direct-call", name="sdk_tool", arguments={})
            extra = {"images": [{"data": PNG, "media_type": "image/png"}]} if field == "images" else {field: native_body()}
            message = LLMMessage(role="tool", name=call.name, tool_call_id=call.id, content="Direct SDK image", is_error=True, **extra)
            messages = [LLMMessage(role="user", content="Inspect"), LLMMessage(role="assistant", tool_calls=[call]), message]
            original = deepcopy(message)
            validation_error = None
            stream_error = None
            try:
                adapter.validate_context(messages)
            except ValueError as error:
                validation_error = str(error)
            try:
                stream_events = [event async for event in adapter.stream_chat(messages)]
            except ValueError as error:
                stream_error = str(error)
                stream_events = []
            (tmp_path / "observations.json").write_text(json.dumps({"field": field, "ability": ability,
                "validationError": validation_error, "streamError": stream_error,
                "streamEvents": [{"type": str(event.type), "content": event.content} for event in stream_events],
                "requests": len(requests), "messageUnchanged": original == message}, ensure_ascii=False, indent=2))
            assert original == message
            if ability == "text":
                assert validation_error and "text-only" in validation_error
                assert stream_error and len(requests) == 0
            else:
                assert validation_error is None and stream_error is None and len(requests) == 1
                output = output_for(requests[0], call.id)
                assert sum(item.get("type") == "input_image" for item in output) == 1
            assert not errors
        finally:
            await adapter.aclose()
