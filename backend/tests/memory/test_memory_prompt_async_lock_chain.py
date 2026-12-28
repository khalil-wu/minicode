from __future__ import annotations

import asyncio
import json
from pathlib import Path
import threading
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from filelock import Timeout as FileLockTimeout

from backend.agent.context import ContextBuilder, clone_context_builder
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.turn_context_runtime import prepare_turn_context
from backend.config import LLMSettings
from backend.llm.openai_adapter import OpenAIAdapter
from backend.memory.settings import MemoryVersion
from backend.tests.responses.test_responses_websocket import terminal
from backend.memory.file_memory import FileMemory
from backend.memory.local_backend import LocalMemoryBackend
from backend.memory.manager import MemoryManager
from backend.tools.memory_tools import MemoryReadTool


def messages_text(messages):
    return "\n".join(str(message.content) for message in messages)


def budget_messages(builder, state, root):
    render = getattr(builder, "_render_budget_messages", builder._render_prompt_messages)
    return render(state, root)


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["build", "prepare", "start", "system"])
@pytest.mark.parametrize("version", [MemoryVersion.V1, MemoryVersion.V2])
async def test_real_memory_tool_lock_keeps_other_owner_context_and_cancel_responsive(tmp_path, monkeypatch, entry, version):
    memory = FileMemory(tmp_path / "memory", version=version)
    summary = memory.memory_dir / "memory_summary.md"
    summary.write_text("v1\nPRIOR_OWNER_SUMMARY", encoding="utf8")
    state = AgentState(user_message="Read committed memory", workspace_root=tmp_path)
    builder = ContextBuilder(memory_manager=MemoryManager(memory), workspace_root=tmp_path)
    await builder.start_turn(state.user_message, state)
    await builder.build(state)  # Consume the initial request's prepared parts.
    entered, release = threading.Event(), threading.Event()
    timestamps = {}
    original_read = LocalMemoryBackend.read

    def gated_read(backend, **kwargs):
        # The real MemoryReadTool has acquired its actual reset FileLock here.
        summary.write_text("v1\nHALF_PUBLISHED_SENTINEL", encoding="utf8")
        entered.set()
        assert release.wait(5)
        summary.write_text("v1\nCOMPLETE_OWNER_SUMMARY", encoding="utf8")
        timestamps["released"] = time.monotonic()
        return original_read(backend, **kwargs)

    monkeypatch.setattr(LocalMemoryBackend, "read", gated_read)
    holder = asyncio.create_task(MemoryReadTool(memory).execute({"path": "MEMORY.md" if version is MemoryVersion.V1 else "memory_summary.md"}))
    assert await asyncio.to_thread(entered.wait, 2)
    # A synchronous independent timer also releases the lock on the unfixed
    # baseline, so a blocked event loop cannot deadlock this reproduction.
    timer = threading.Timer(.4, release.set)
    timer.start()
    spans = []

    async def probe_other_owner():
        other = ContextBuilder(workspace_root=tmp_path / "other")
        other_state = AgentState(user_message="Other owner is alive", workspace_root=tmp_path / "other")
        await other.start_turn(other_state.user_message, other_state)
        assert "Other owner is alive" in messages_text(await other.build(other_state))
        timestamps["otherOwner"] = time.monotonic()
        cancelled = asyncio.create_task(asyncio.Event().wait())
        cancelled.cancel()
        with pytest.raises(asyncio.CancelledError):
            await cancelled
        timestamps["cancel"] = time.monotonic()

    async def target():
        if entry == "start":
            await builder.start_turn("Next real turn", state)
            return await builder.build(state)
        if entry == "system":
            await builder.prepare_system_prompt(state)
            return await builder.build(state)
        if entry == "prepare":
            prepared = await prepare_turn_context(context=builder, state=state, llm=None,
                tool_schemas=[], request_metadata={}, metadata={}, external_metadata=None,
                tool_context=SimpleNamespace(run_context=RunContext(), metadata={}),
                turn_kernel=SimpleNamespace(emit_runtime_span=AsyncMock(side_effect=lambda *a, **k: spans.append(k))),
                run_id="waiting-memory-owner")
            return prepared.messages
        return await builder.build(state)

    waiting = asyncio.create_task(target())
    probe = asyncio.create_task(probe_other_owner())
    try:
        messages, _ = await asyncio.wait_for(asyncio.gather(waiting, probe), 4)
        assert not (await holder).is_error
        text = messages_text(messages)
        assert "COMPLETE_OWNER_SUMMARY" in text
        assert "HALF_PUBLISHED_SENTINEL" not in text and "PRIOR_OWNER_SUMMARY" not in text
        assert timestamps["otherOwner"] < timestamps["released"]
        assert timestamps["cancel"] < timestamps["released"]
        # Budget projection consumes the same successfully captured prompt;
        # it does not reacquire a memory lock on the event loop.
        assert "COMPLETE_OWNER_SUMMARY" in messages_text(budget_messages(builder, state, tmp_path))
        captured = []
        async def respond(request):
            captured.append({"url": str(request.url), "body": json.loads(request.content)})
            return httpx.Response(200, json=terminal("memory-request")["response"])
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            adapter = OpenAIAdapter(LLMSettings(provider="custom", api_key="fixture", model="fixture",
                wire_api="responses", base_url="https://memory.test/v1"), http_client=client)
            try:
                payload, *_ = adapter._responses_request_payload(messages, [], None)
                payload["stream"] = False
                await adapter._create_responses_request(payload)
            finally:
                await adapter.aclose()
        wire = json.dumps(captured)
        assert "COMPLETE_OWNER_SUMMARY" in wire
        assert "HALF_PUBLISHED_SENTINEL" not in wire and "PRIOR_OWNER_SUMMARY" not in wire
        assert any(message.role == "developer" and message.content_kind == "memories.instructions"
            and "COMPLETE_OWNER_SUMMARY" in message.content for message in messages)
        # The native request preserves the memory producer's developer boundary.
        body = captured[0]["body"]
        assert "instructions" not in body
        assert body["input"][0]["role"] == "developer" and body["input"][0]["id"].startswith("msg_")
        assert any(item.get("role") == "developer" and any(part.get("type") == "input_text"
            and "COMPLETE_OWNER_SUMMARY" in part["text"] for part in item.get("content", []))
            for item in body["input"])
        (tmp_path / "observations.json").write_text(json.dumps({"entry": entry, "version": version.value,
            "timestamps": timestamps, "prompt": text, "spans": spans, "wire": captured}, default=str))
    finally:
        release.set()
        timer.cancel()
        await asyncio.gather(holder, waiting, probe, return_exceptions=True)
        await asyncio.to_thread(timer.join)


@pytest.mark.asyncio
async def test_cancelled_prompt_read_drains_native_lock_worker_without_installing_partial_memory(tmp_path, monkeypatch):
    memory = FileMemory(tmp_path / "memory")
    summary = memory.memory_dir / "memory_summary.md"
    summary.write_text("v1\nCANCEL_OWNER_SUMMARY", encoding="utf8")
    state = AgentState(user_message="Waiting owner", workspace_root=tmp_path)
    builder = ContextBuilder(memory_manager=MemoryManager(memory), workspace_root=tmp_path)
    entered, release = threading.Event(), threading.Event()

    def hold():
        with memory.reset_lock.acquire(timeout=1):
            entered.set()
            assert release.wait(3)

    holder = asyncio.create_task(asyncio.to_thread(hold))
    assert await asyncio.to_thread(entered.wait, 1)
    waiting = asyncio.create_task(builder.build(state))
    try:
        await asyncio.sleep(.03)
        waiting.cancel()
        await asyncio.sleep(.03)
        assert not waiting.done(), "Cancellation must retain ownership until the native read worker settles"
        assert builder._prepared_prompt_parts is None
        assert getattr(builder, "_prompt_memory_context", "") == ""
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(waiting, 2)
        assert getattr(builder, "_prompt_memory_context", "") == ""
        assert "CANCEL_OWNER_SUMMARY" in messages_text(await builder.build(state))
    finally:
        release.set()
        await asyncio.gather(holder, waiting, return_exceptions=True)


@pytest.mark.asyncio
async def test_memory_disabled_and_uncontended_prompt_keep_existing_semantics(tmp_path):
    memory = FileMemory(tmp_path / "memory")
    (memory.memory_dir / "memory_summary.md").write_text("v1\nUNCONTENDED_SUMMARY", encoding="utf8")
    state = AgentState(user_message="Read", workspace_root=tmp_path)
    enabled = ContextBuilder(memory_manager=MemoryManager(memory), workspace_root=tmp_path)
    disabled = ContextBuilder(workspace_root=tmp_path)
    assert "UNCONTENDED_SUMMARY" in messages_text(await enabled.build(state))
    assert "UNCONTENDED_SUMMARY" not in messages_text(await disabled.build(state))


@pytest.mark.asyncio
async def test_native_lock_timeout_preserves_error_without_freezing_other_owner(tmp_path):
    memory = FileMemory(tmp_path / "timeout-memory")
    (memory.memory_dir / "memory_summary.md").write_text("v1\nTIMEOUT_SUMMARY", encoding="utf8")
    state = AgentState(user_message="Wait", workspace_root=tmp_path)
    builder = ContextBuilder(memory_manager=MemoryManager(memory), workspace_root=tmp_path)
    entered, release = threading.Event(), threading.Event()
    def hold():
        with memory.reset_lock.acquire(timeout=1):
            entered.set()
            assert release.wait(7)
    holder = asyncio.create_task(asyncio.to_thread(hold))
    assert await asyncio.to_thread(entered.wait, 1)
    timer = threading.Timer(5.4, release.set)
    timer.start()
    started = time.monotonic()
    waiting = asyncio.create_task(builder.build(state))
    try:
        await asyncio.sleep(.03)
        observed = time.monotonic()
        assert observed - started < .5
        with pytest.raises(FileLockTimeout):
            await asyncio.wait_for(waiting, 6)
        assert builder._prepared_prompt_parts is None
        assert getattr(builder, "_prompt_memory_context", "") == ""
        await holder
        assert "TIMEOUT_SUMMARY" in messages_text(await builder.build(state))
        (tmp_path / "timeout-observations.json").write_text(json.dumps({"started": started,
            "otherOwnerObserved": observed, "timeoutSeconds": 5.0, "nativeError": "filelock.Timeout"}))
    finally:
        release.set()
        timer.cancel()
        await asyncio.gather(holder, waiting, return_exceptions=True)
        await asyncio.to_thread(timer.join)


@pytest.mark.asyncio
async def test_captured_budget_and_branch_reads_keep_request_owner_and_version(tmp_path):
    memory = FileMemory(tmp_path / "branch-memory", version=MemoryVersion.V2)
    summary = memory.memory_dir / "memory_summary.md"
    summary.write_text("v1\nORIGINAL_REQUEST_MEMORY", encoding="utf8")
    state = AgentState(user_message="Original", workspace_root=tmp_path)
    builder = ContextBuilder(memory_manager=MemoryManager(memory), workspace_root=tmp_path)
    original_messages = await builder.build(state)
    branch = clone_context_builder(builder)
    summary.write_text("v1\nNEXT_BRANCH_MEMORY", encoding="utf8")
    assert "ORIGINAL_REQUEST_MEMORY" in messages_text(budget_messages(builder, state, tmp_path))
    assert "ORIGINAL_REQUEST_MEMORY" in messages_text(budget_messages(branch, state, tmp_path))
    assert "NEXT_BRANCH_MEMORY" in messages_text(await branch.build(state))
    assert "ORIGINAL_REQUEST_MEMORY" in messages_text(budget_messages(builder, state, tmp_path))
    assert "NEXT_BRANCH_MEMORY" not in messages_text(original_messages)
    # Explicit standalone synchronous rendering remains fresh, for the worker
    # preview API and existing callers outside async request preparation.
    assert "NEXT_BRANCH_MEMORY" in messages_text(builder._render_prompt_messages(state, tmp_path))
    cold = ContextBuilder(memory_manager=MemoryManager(memory), workspace_root=tmp_path)
    cold.load_snapshot(builder.export_snapshot())
    assert "NEXT_BRANCH_MEMORY" in messages_text(await cold.build(state))
