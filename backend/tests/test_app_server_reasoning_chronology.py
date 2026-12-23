"""Real Responses/tool chronology survives partial persistence and cold APIs."""
from __future__ import annotations

import asyncio
from copy import deepcopy
import hashlib
import json
import shutil
from types import SimpleNamespace

import httpx
import pytest

from backend.agent.execution_journal import execution_journal_owner
from backend.agent.runtime import AgentRuntime
from backend.app_server.service import AppServerService
from backend.config import AgentSettings, AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.openai_adapter import OpenAIAdapter
from backend.memory.settings import MemorySettings
from backend.sdk import SDKSession
from backend.tools.read_file import ReadFileTool
from backend.tools.registry import ToolRegistry


def _responses_frames(before_reasoning, request_number):
    response_id = f"response-{request_number}"
    frames = [{"type": "response.created", "response": {
        "id": response_id, "model": "gpt-6.1-sol", "status": "in_progress", "output": [],
    }}]
    output = []

    def reasoning(item_id, text):
        index = len(output)
        item = {"type": "reasoning", "id": item_id, "summary": [{"type": "summary_text", "text": text}]}
        frames.extend([
            {"type": "response.output_item.added", "output_index": index,
             "item": {"type": "reasoning", "id": item_id, "summary": []}},
            {"type": "response.reasoning_summary_part.added", "item_id": item_id, "output_index": index,
             "summary_index": 0, "part": {"type": "summary_text", "text": ""}},
            {"type": "response.reasoning_summary_text.delta", "item_id": item_id, "output_index": index,
             "summary_index": 0, "delta": text},
            {"type": "response.reasoning_summary_text.done", "item_id": item_id, "output_index": index,
             "summary_index": 0, "text": text},
            {"type": "response.output_item.done", "output_index": index, "item": item},
        ])
        output.append(item)

    if request_number == 1:
        if before_reasoning:
            reasoning("reason-before", "Before real file read")
        index = len(output)
        call = {"type": "function_call", "id": "function-read", "call_id": "call-read", "name": "read_file",
                "arguments": json.dumps({"file_path": "fixture.txt"}), "status": "completed"}
        frames.extend([
            {"type": "response.output_item.added", "output_index": index,
             "item": {**call, "arguments": "", "status": "in_progress"}},
            {"type": "response.function_call_arguments.delta", "item_id": "function-read", "output_index": index,
             "delta": call["arguments"]},
            {"type": "response.function_call_arguments.done", "item_id": "function-read", "output_index": index,
             "arguments": call["arguments"]},
            {"type": "response.output_item.done", "output_index": index, "item": call},
        ])
        output.append(call)
    else:
        reasoning("reason-after", "After real file read")
        index = len(output)
        text = "Actual file read accepted"
        message = {"type": "message", "id": "reply", "role": "assistant", "status": "completed",
                   "phase": "final_answer", "content": [{"type": "output_text", "text": text, "annotations": []}]}
        frames.extend([
            {"type": "response.output_item.added", "output_index": index,
             "item": {**message, "content": [], "status": "in_progress"}},
            {"type": "response.output_text.delta", "item_id": "reply", "output_index": index,
             "content_index": 0, "delta": text},
            {"type": "response.output_text.done", "item_id": "reply", "output_index": index,
             "content_index": 0, "text": text},
            {"type": "response.output_item.done", "output_index": index, "item": message},
        ])
        output.append(message)
    frames.append({"type": "response.completed", "response": {
        "id": response_id, "status": "completed", "model": "gpt-6.1-sol", "output": output,
    }})
    return [{**frame, "sequence_number": index} for index, frame in enumerate(frames)]


def _raw_order(transcript):
    return [
        block.get("item", {}).get("id") if block["type"] == "thread_item"
        else block.get("record", {}).get("id") if block["type"] == "tool_call"
        else block.get("itemId") or block["type"]
        for message in transcript if message.get("role") == "assistant"
        for block in message.get("blocks", [])
    ]


def _public_order(items):
    return [item["id"] for item in items if item["type"] != "userMessage"]


@pytest.mark.asyncio
@pytest.mark.parametrize("before_reasoning,same_millisecond", [
    pytest.param(True, False, id="reason-tool-reason"),
    pytest.param(False, False, id="tool-reason"),
    pytest.param(True, True, id="same-millisecond-first-position"),
])
async def test_real_responses_tool_chronology_survives_partial_and_cold_history(
    tmp_path, monkeypatch, before_reasoning, same_millisecond,
):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    fixture = workspace / "fixture.txt"
    fixture.write_text("Owned read-only fixture\n")
    fixture_hash = hashlib.sha256(fixture.read_bytes()).hexdigest()
    store = tmp_path / "repository"
    release, arrived = asyncio.Event(), asyncio.Event()
    events, sdk_events, writes, requests, frames_seen = [], [], [], [], []
    receipt = {"remoteRequests": False, "sameMillisecond": same_millisecond}
    runtime = AgentRuntime(metrics_file=tmp_path / "runtime/metrics.jsonl", enable_lease_heartbeat=False)
    # Use the production runtime in this fixture's root without changing HOME or
    # the owner's runtime implementation, registry consumers, journal or storage.
    monkeypatch.setattr("backend.agent.runtime.default_runtime", lambda: runtime)
    if same_millisecond:
        monkeypatch.setattr("backend.app_server.turn_bridge.time", SimpleNamespace(time=lambda: 1_796_832_800.0))

    class Stream(httpx.AsyncByteStream):
        async def __aiter__(self):
            for frame in self.frames:
                frames_seen.append(deepcopy(frame))
                yield ("data: " + json.dumps(frame) + "\n\n").encode()
                if frame.get("type") == "response.reasoning_summary_text.delta" and frame.get("item_id") == "reason-after":
                    await release.wait()
            yield b"data: [DONE]\n\n"

        def __init__(self, frames):
            self.frames = frames

        async def aclose(self):
            pass

    async def transport(request):
        assert request.url.host == "example.test" and request.url.path == "/v1/responses"
        requests.append({"method": request.method, "url": str(request.url), "body": json.loads(request.content)})
        assert len(requests) <= 2, "Unexpected auxiliary/retry provider request"
        return httpx.Response(200, headers={"content-type": "text/event-stream"},
                              stream=Stream(_responses_frames(before_reasoning, len(requests))), request=request)

    class RPC:
        async def notify(self, method, params):
            events.append({"method": method, "params": deepcopy(params)})
            if method == "item/reasoning/summaryTextDelta" and params.get("itemId") == "reason-after":
                arrived.set()

    settings = LLMSettings(provider="custom", model="gpt-6.1-sol", api_key="synthetic-local-fixture",
                           base_url="https://example.test/v1", wire_api="responses", proxy_mode="direct",
                           responses_websocket=False)
    config = AppConfig(llm=settings, agent=AgentSettings(code_mode_only=False, max_iterations=3),
                       memories=MemorySettings(generate_memories=False, use_memories=False))
    monkeypatch.setattr("backend.config.load_config", lambda **_: config)

    def registry_factory(artifact_store, **kwargs):
        registry = ToolRegistry()
        registry.register(ReadFileTool(artifact_store))
        return registry

    monkeypatch.setattr("backend.services.tool_registry_factory.build_tool_registry", registry_factory)
    query = SDKSession.query

    async def observed_query(owner, message, **kwargs):
        async for event in query(owner, message, **kwargs):
            sdk_events.append({"type": event.type, "data": deepcopy(event.data)})
            yield event

    monkeypatch.setattr(SDKSession, "query", observed_query)
    upsert = ConversationRepository.upsert_transcript_message

    def observed_upsert(owner, thread_id, message):
        # Snapshot the input timeline before the repository consumes this write.
        write = {"threadId": thread_id, "input": deepcopy(message),
                 "wireCount": len(frames_seen), "rpcCount": len(events)}
        result = upsert(owner, thread_id, message)
        writes.append(write)
        return result

    monkeypatch.setattr(ConversationRepository, "upsert_transcript_message", observed_upsert)

    # These observations share one event log. Reuse that connection when
    # resuming during the running turn so it receives each item exactly once.
    peer = RPC()

    async def history(owner, thread_id):
        return {
            "read": await owner.handle_thread_read({"threadId": thread_id, "includeTurns": True}, peer),
            "resume": await owner.handle_thread_resume({"threadId": thread_id}, peer),
            "turns": await owner.handle_thread_turns_list({"threadId": thread_id, "itemsView": "full"}, peer),
            "items": await owner.handle_thread_items_list({"threadId": thread_id}, peer),
        }

    task, service, adapter = None, None, None
    async with httpx.AsyncClient(transport=httpx.MockTransport(transport)) as client:
        adapter = OpenAIAdapter(settings, http_client=client)
        try:
            repository = ConversationRepository(base_dir=store)
            service = AppServerService(repository=repository, default_workspace=workspace,
                                       llm_factory=lambda *_args, **_kwargs: adapter)
            thread_id = (await service.handle_thread_start({"cwd": str(workspace), "approvalPolicy": "never",
                                                           "sandbox": "danger-full-access"}, peer))["thread"]["id"]
            turn_id = (await service.handle_turn_start({"threadId": thread_id, "input": [
                {"type": "text", "text": "Read fixture and reason after it"},
            ]}, peer))["turn"]["id"]
            active = service._active_turns[(thread_id, turn_id)]
            task = active.task
            await asyncio.wait_for(arrived.wait(), 15)
            await active.flush_persistence()
            receipt["partialRaw"] = deepcopy(repository.get_conversation(thread_id).transcript)
            receipt["partialWarm"] = await history(service, thread_id)
            clone = tmp_path / "partial-cold-repository"
            shutil.copytree(store, clone)
            cold = AppServerService(repository=ConversationRepository(base_dir=clone), default_workspace=workspace,
                                    llm_factory=lambda *_args, **_kwargs: adapter)
            try:
                receipt["partialCold"] = await history(cold, thread_id)
            finally:
                await cold.shutdown()
            release.set()
            await asyncio.wait_for(task, 15)
            receipt["finalRaw"] = deepcopy(repository.get_conversation(thread_id).transcript)
            receipt["finalWarm"] = await history(service, thread_id)
            await service.shutdown()
            service = None
            cold = AppServerService(repository=ConversationRepository(base_dir=store), default_workspace=workspace,
                                    llm_factory=lambda *_args, **_kwargs: adapter)
            try:
                receipt["finalCold"] = await history(cold, thread_id)
            finally:
                await cold.shutdown()
            owner = execution_journal_owner("conversation", repository.store_instance_id(), thread_id)
            journal = runtime.execution_journal(owner)
            receipt["journal"] = [json.loads(line) for line in journal.path.read_text().splitlines() if line]
            receipt.update({"threadId": thread_id, "turnId": turn_id, "completed": True})
        finally:
            release.set()
            if task is not None and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            if service is not None:
                await service.shutdown()
            await adapter.aclose()
            runtime.close(release_lease=True)
            receipt.update({"httpRequests": requests, "wireFrames": frames_seen, "sdkEvents": sdk_events,
                            "rpcEvents": events, "repositoryWrites": writes})
            (tmp_path / "receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2, default=str) + "\n")

    expected = (["reason-before"] if before_reasoning else []) + ["call-read", "reason-after"]
    starts = [event["params"]["item"] for event in events if event["method"] == "item/started"]
    # SDK announcements and previews remain available to the chat stream. Only
    # the completed provider call can start a v2 dynamicToolCall.
    calls = [event["data"] for event in sdk_events if event["type"] == "tool_call"]
    assert [call["status"] for call in calls] == ["pending", "pending", "running"]
    [user] = [item for item in receipt["finalRaw"] if item.get("role") == "user"]
    assert starts[0]["type"] == "userMessage" and starts[0]["clientId"] is None
    assert [item["id"] for item in starts] == [user["id"], *expected, "reply"]
    [started] = [item for item in starts if item["id"] == "call-read"]
    [completed] = [event["params"]["item"] for event in events if event["method"] == "item/completed"
                   and event["params"]["item"]["id"] == "call-read"]
    assert started["arguments"] == completed["arguments"] == {"file_path": "fixture.txt"}
    assert started["startedAtMs"] == completed["startedAtMs"]
    assert isinstance(completed["completedAtMs"], int) and completed["durationMs"] >= 0
    if same_millisecond:
        assert len({item["startedAtMs"] for item in starts}) == 1
    tool_results = [event["data"] for event in sdk_events if event["type"] == "tool_result"]
    assert len(tool_results) == 1 and tool_results[0]["is_error"] is False
    assert len(requests) == 2
    replay = [item for item in requests[1]["body"]["input"] if item.get("call_id") == "call-read"]
    assert [item["type"] for item in replay] == ["function_call", "function_call_output"]
    assert json.loads(replay[0]["arguments"]) == started["arguments"]
    output = [item for item in requests[1]["body"]["input"]
              if item.get("type") == "function_call_output" and item.get("call_id") == "call-read"]
    assert len(output) == 1 and fixture_hash in output[0]["output"]
    journal_ids = [row["payload"]["item_id"] if row["event_type"] == "progress"
                   else row["payload"]["tool_call"]["id"]
                   for row in receipt["journal"]
                   if (row["event_type"] == "progress" and row["payload"].get("kind") == "reasoning_summary")
                   or row["event_type"] == "tool_use"]
    assert journal_ids == expected
    mismatches = []
    for phase in ("partial", "final"):
        phase_expected = expected + (["reply"] if phase == "final" else [])
        raw = _raw_order(receipt[phase + "Raw"])
        if raw != phase_expected:
            mismatches.append((phase + "Raw", raw, phase_expected))
        for temperature in ("Warm", "Cold"):
            payload = receipt[phase + temperature]
            [entry] = [entry for entry in payload["items"]["data"] if entry["item"]["id"] == "call-read"]
            assert entry["item"] == completed
            assert (entry["startedAtMs"], entry["completedAtMs"]) == (started["startedAtMs"], completed["completedAtMs"])
            orders = {name: _public_order([item for turn in payload[name]["thread"]["turns"] for item in turn["items"]])
                      for name in ("read", "resume")}
            orders["turns"] = _public_order([item for turn in payload["turns"]["data"] for item in turn["items"]])
            orders["items"] = _public_order([entry["item"] for entry in payload["items"]["data"]])
            for consumer, order in orders.items():
                if order != phase_expected:
                    mismatches.append((phase + temperature + "." + consumer, order, phase_expected))
    # The SSE fixture pauses after reason-after. Use its actual frame offsets,
    # independent of persisted IDs, text and timestamps (which may all tie).
    reason_delta = next(i for i, frame in enumerate(frames_seen, 1)
                        if frame["type"] == "response.reasoning_summary_text.delta" and frame["item_id"] == "reason-after")
    reply_delta = next(i for i, frame in enumerate(frames_seen, 1)
                       if frame["type"] == "response.output_text.delta" and frame["item_id"] == "reply")
    reply_completed = next(i for i, event in enumerate(events, 1)
                           if event["method"] == "item/completed" and event["params"]["item"]["id"] == "reply")
    assert reason_delta < reply_delta
    observed = set()
    call_done = next(i for i, frame in enumerate(frames_seen, 1)
                     if frame["type"] == "response.output_item.done" and frame["item"].get("call_id") == "call-read")
    for index, write in enumerate(writes):
        message = write["input"]
        for call in message.get("tool_calls", []):
            assert write["wireCount"] >= call_done
            assert call["args"] == started["arguments"] and call["startedAtMs"] == started["startedAtMs"]
        order = _raw_order([message])
        if write["wireCount"] < reason_delta:
            assert order == expected[:len(order)] and len(order) < len(expected)
            continue
        has_answer = write["wireCount"] >= reply_delta
        write_expected = expected + (["reply"] if has_answer else [])
        if order != write_expected:
            mismatches.append((f"repositoryWrite[{index}]", order, write_expected))
        assert message["content"] == (frames_seen[reply_delta - 1]["delta"] if has_answer else "")
        observed.add((has_answer, write["rpcCount"] >= reply_completed, message["terminal_status"]))
    assert {(False, False, "in_progress"), (True, True, "in_progress"), (True, True, "completed")} <= observed
    assert mismatches == [], f"Provider/tool chronology changed in persistence or cold consumers: {mismatches}"
