"""client.rs prefix identity and developer boundaries on real HTTP and WS."""

from copy import deepcopy
from dataclasses import replace
from uuid import NAMESPACE_OID, uuid5

import pytest

from backend.llm.base import LLMMessage
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.tests.tools.test_committed_tool_scheduling import WorkTool, run_case
from backend.tests.responses.test_responses_websocket import endpoint, function_call, terminal
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint
from backend.tests.responses.test_source_responses_lite_chain import adapter_for


@pytest.mark.asyncio
@pytest.mark.parametrize("lite", [False, True])
async def test_base_is_exact_and_developer_fragments_retain_their_own_boundaries(tmp_path, lite):
    with RateEndpoint(root=tmp_path / "http") as server:
        adapter = adapter_for(server)
        adapter.apply_model_request_policy(ModelRequestPolicy(model="fixture-model", use_responses_lite=lite))
        base = "  literal base 😀\r\n"
        developer = LLMMessage(role="developer", content=" duplicate fragment ",
            content_kind="memories.instructions", content_metadata={"detail": "original", "source": "fixture"})
        messages = [LLMMessage(role="system", content=base), developer, deepcopy(developer),
                    LLMMessage(role="user", content="go")]
        original = deepcopy(messages)
        try:
            for source in (messages, messages, [replace(messages[0], content=base + "updated"), *messages[1:]]):
                events = [event async for event in adapter.stream_chat(source,
                    metadata={"thread_id": "source-thread", "session_id": "source-session", "turn_id": "source-turn"})]
                assert events[-1].type.value == "done"
            first, retry, changed = server.requests
            assert "instructions" not in first
            assert first["input"][0] == retry["input"][0]
            namespace = uuid5(NAMESPACE_OID, "source-thread")
            assert first["input"][0]["id"] == "msg_" + str(uuid5(namespace, base))
            assert changed["input"][0]["id"] != first["input"][0]["id"]
            assert first["input"][0]["content"][0]["text"] == base
            assert first["input"][0]["internal_chat_message_metadata_passthrough"] == {
                "content_item_kinds": ["model.base_instructions"]}
            fragments = first["input"][1:3]
            assert len(fragments) == 2
            assert all(item["content"][0]["text"] == developer.content for item in fragments)
            for item in fragments:
                metadata = item["internal_chat_message_metadata_passthrough"]
                assert metadata["content_item_kinds"] == ["memories.instructions"]
                assert ("content_item_metadata" in metadata) is lite
            assert messages == original
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("lite", [False, True])
@pytest.mark.parametrize("base", [None, ""])
async def test_empty_base_never_absorbs_a_developer_only_prefix(tmp_path, lite, base):
    with RateEndpoint(root=tmp_path / "http") as server:
        adapter = adapter_for(server)
        adapter.apply_model_request_policy(ModelRequestPolicy(model="fixture-model", use_responses_lite=lite))
        messages = ([] if base is None else [LLMMessage(role="system", content=base)]) + [
            LLMMessage(role="developer", content="only developer"), LLMMessage(role="user", content="go")]
        try:
            _ = [event async for event in adapter.stream_chat(messages)]
            [request] = server.requests
            assert "instructions" not in request
            assert [item["role"] for item in request["input"]] == ["developer", "user"]
            assert request["input"][0]["content"][0]["text"] == "only developer"
            assert "id" not in request["input"][0]
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("lite", [False, True])
async def test_feature_gate_covers_the_prompt_only_base_item(tmp_path, lite):
    with RateEndpoint(root=tmp_path / "http") as server:
        adapter = adapter_for(server)
        adapter.apply_model_request_policy(ModelRequestPolicy(model="fixture-model", use_responses_lite=lite))
        adapter.configure_content_item_kinds(False)
        try:
            _ = [event async for event in adapter.stream_chat([
                LLMMessage(role="system", content="base"), LLMMessage(role="user", content="go")])]
            [request] = server.requests
            assert request["input"][0]["id"].startswith("msg_")
            assert "internal_chat_message_metadata_passthrough" not in request["input"][0]
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
async def test_regular_responses_tool_continuation_reuses_the_native_base_prefix(tmp_path):
    async def respond(socket, request, index):
        import json
        await socket.send(json.dumps(terminal(str(index), output=[function_call()] if index == 1 else None)))
    async with endpoint(respond, handle_warmup=True) as (adapter, requests, connections):
        state, _, _ = await run_case(tmp_path, adapter, [WorkTool("inspect")])
        assert state.terminal_status == "completed", state.stopped_reason
        assert len(requests) == 2 and len(connections) == 1
        assert "instructions" not in requests[0]
        assert requests[0]["input"][0]["id"].startswith("msg_")
        assert requests[1]["previous_response_id"] == "1"
        assert len(requests[1]["input"]) == 1
        assert requests[1]["input"][0]["type"] == "function_call_output"
