"""Completed empty provider messages retain identity and phase in cold v2 history."""

import pytest

from backend.agent.provider_stream_event_dispatch import _completed_empty_assistant_item
from backend.app_server.service import _transcript_to_turns
from backend.llm.base import StreamEvent, StreamEventType


@pytest.mark.parametrize("provider", ["openai_chat_completions", "test_provider", ""])
def test_empty_assistant_projection_requires_responses_adapter_provenance(provider):
    event = StreamEvent(
        type=StreamEventType.TEXT_CHUNK,
        lifecycle="item_completed",
        raw={"provider": provider} if provider else {},
        provider_items=[{
            "type": "message",
            "role": "assistant",
            "id": "not-responses-item",
            "content": [],
        }],
    )

    assert _completed_empty_assistant_item(event) is None


def test_completed_empty_phased_message_survives_cold_history_projection():
    transcript = [{
        "id": "assistant-carrier",
        "role": "assistant",
        "turn_id": "turn-empty-phase",
        "content": "",
        "blocks": [{
            "type": "text",
            "itemId": "empty-commentary-item",
            "content": "",
            "source": "commentary",
            "status": "completed",
            "isStreaming": False,
            "providerRaw": {"message_phase": "commentary"},
        }],
    }]

    turns = _transcript_to_turns(transcript)

    assert turns[0]["items"] == [{
        "id": "empty-commentary-item",
        "type": "agentMessage",
        "text": "",
        "phase": "commentary",
    }]


@pytest.mark.parametrize("extra", [
    {"private_model_only": True},
    {"isStreaming": True, "status": "in_progress"},
])
def test_cold_item_projection_omits_private_and_unfinished_text_blocks(extra):
    transcript = [{
        "id": "carrier", "turn_id": "turn", "role": "assistant", "content": "Accepted.",
        "blocks": [
            {"type": "text", "itemId": "hidden", "source": "commentary", "content": "Not public.",
             "status": "completed", **extra},
            {"type": "text", "itemId": "answer", "source": "model_final", "content": "Accepted.",
             "status": "completed", "providerRaw": {"message_phase": "final_answer"}},
        ],
    }]
    assert _transcript_to_turns(transcript)[0]["items"] == [
        {"id": "answer", "type": "agentMessage", "text": "Accepted.", "phase": "final_answer"},
    ]


def test_empty_streaming_message_is_not_promoted_to_completed_history_item():
    transcript = [{
        "id": "assistant-carrier",
        "role": "assistant",
        "turn_id": "turn-empty-phase",
        "content": "",
        "blocks": [{
            "type": "text",
            "itemId": "empty-commentary-item",
            "content": "",
            "source": "commentary",
            "status": "in_progress",
            "isStreaming": True,
            "providerRaw": {"message_phase": "commentary"},
        }],
    }]

    turns = _transcript_to_turns(transcript)

    assert turns[0]["items"] == []


@pytest.mark.asyncio
async def test_completed_empty_message_survives_transcript_context_fallback_and_provider_replay(tmp_path):
    from types import SimpleNamespace

    import httpx

    from backend.app_server.turn_bridge import build_restored_context_builder
    from backend.config import AppConfig, LLMSettings
    from backend.llm.openai_adapter import OpenAIAdapter
    from backend.memory.settings import MemorySettings

    settings = LLMSettings(
        api_key="fixture",
        provider="openai",
        base_url="https://fixture.invalid/v1",
        model="fixture-model",
        wire_api="responses",
    )

    def reject_request(request):
        raise AssertionError(f"History projection unexpectedly made a request: {request.url}")

    async with httpx.AsyncClient(transport=httpx.MockTransport(reject_request)) as client:
        adapter = OpenAIAdapter(settings, http_client=client)
        try:
            workspace = tmp_path / "workspace"
            workspace.mkdir()
            config = AppConfig(
                llm=settings,
                memories=MemorySettings(generate_memories=False, use_memories=False),
            )
            base_message = {
                "id": "assistant-carrier",
                "role": "assistant",
                "content": "Visible answer.",
                "blocks": [{
                    "type": "text",
                    "itemId": "empty-commentary-item",
                    "content": "",
                    "source": "commentary",
                    "status": "completed",
                    "isStreaming": False,
                    "providerRaw": {"message_phase": "commentary"},
                }, {
                    "type": "text",
                    "itemId": "visible-final-item",
                    "content": "Visible answer.",
                    "source": "model_final",
                    "status": "completed",
                    "isStreaming": False,
                    "providerRaw": {"message_phase": "final_answer"},
                }],
            }
            record = SimpleNamespace(
                id="empty-history-fixture",
                context_snapshot={},
                transcript=[
                    {"id": "user-1", "role": "user", "content": "Keep this prompt."},
                    base_message,
                ],
            )

            restored = build_restored_context_builder(
                record,
                llm=adapter,
                workspace_root=workspace,
                config=config,
            )
            wire = adapter._build_responses_input(restored._history)
            assert wire == [
                {
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": "Keep this prompt."}],
                },
                {
                    "type": "message",
                    "id": "empty-commentary-item",
                    "role": "assistant",
                    "content": [],
                    "phase": "commentary",
                },
                {
                    "type": "message",
                    "id": "visible-final-item",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "Visible answer."}],
                    "phase": "final_answer",
                },
            ]

            unfinished = {
                **base_message,
                "blocks": [
                    {
                        **base_message["blocks"][0],
                        "status": "in_progress",
                        "isStreaming": True,
                    },
                    base_message["blocks"][1],
                ],
            }
            unfinished_record = SimpleNamespace(
                id="empty-history-fixture-unfinished",
                context_snapshot={},
                transcript=[
                    {"id": "user-1", "role": "user", "content": "Keep this prompt."},
                    unfinished,
                ],
            )
            unfinished_builder = build_restored_context_builder(
                unfinished_record,
                llm=adapter,
                workspace_root=workspace,
                config=config,
            )
            unfinished_wire = adapter._build_responses_input(unfinished_builder._history)
            assert not any(item.get("id") == "empty-commentary-item" for item in unfinished_wire)
            assert any(
                item.get("role") == "assistant"
                and any(part.get("text") == "Visible answer."
                        for part in item.get("content", []) if isinstance(part, dict))
                for item in unfinished_wire
            )
        finally:
            await adapter.aclose()


def test_completed_refusal_is_not_an_empty_message_boundary():
    event = StreamEvent(
        type=StreamEventType.TEXT_CHUNK, lifecycle="item_completed",
        raw={"provider": "openai_responses"},
        provider_items=[{
            "type": "message", "role": "assistant", "id": "refusal",
            "content": [{"type": "refusal", "refusal": "Refusal text."}],
        }],
    )
    assert _completed_empty_assistant_item(event) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy_snapshot", [False, True])
async def test_cold_history_replays_identified_messages_when_commentary_precedes_answer(tmp_path, legacy_snapshot):
    """A final-answer carrier's scalar text is not the concatenation of its UI blocks."""
    from types import SimpleNamespace

    import httpx

    from backend.app_server.turn_bridge import build_restored_context_builder
    from backend.config import AppConfig, LLMSettings
    from backend.llm.openai_adapter import OpenAIAdapter
    from backend.memory.settings import MemorySettings

    settings = LLMSettings(
        api_key="fixture", provider="openai", base_url="https://fixture.invalid/v1",
        model="fixture-model", wire_api="responses",
    )

    def reject_request(request):
        raise AssertionError(f"History projection unexpectedly made a request: {request.url}")

    async with httpx.AsyncClient(transport=httpx.MockTransport(reject_request)) as client:
        adapter = OpenAIAdapter(settings, http_client=client)
        try:
            workspace = tmp_path / "workspace"
            workspace.mkdir()
            config = AppConfig(
                llm=settings,
                memories=MemorySettings(generate_memories=False, use_memories=False),
            )
            blocks = [
                ("empty-commentary", "", "commentary", "commentary"),
                ("visible-commentary", "Work update.", "commentary", "commentary"),
                ("empty-partial", "", "partial_answer", "partial_answer"),
                ("visible-final", "Visible answer.", "model_final", "final_answer"),
            ]
            transcript_message = {
                "id": "assistant-carrier", "role": "assistant", "turn_id": "turn-one",
                "terminal_status": "completed",
                "content": "Visible answer.",
                "blocks": [
                    {
                        "type": "text", "itemId": item_id, "content": text,
                        "source": source, "status": "completed", "isStreaming": False,
                        "providerRaw": {"message_phase": phase},
                    }
                    for item_id, text, source, phase in blocks
                ],
            }
            record = SimpleNamespace(
                id="mixed-history-fixture", context_snapshot={},
                transcript=[
                    {"id": "user-1", "role": "user", "content": "Keep this prompt."},
                    transcript_message,
                ],
            )
            if legacy_snapshot:
                record.context_snapshot = {"history": [
                    {"role": "user", "content": "Keep this prompt.", "is_user_input": True,
                     "accepted_input": {"turn_id": "turn-one", "model_item_id": "msg_prompt",
                                        "order": 0, "text_start": 0, "text_length": 17, "single_text": True}},
                    {"role": "assistant", "content": "Visible answer.", "answer_source": "model_final",
                     "phase": "final_answer"},
                ]}

            restored = build_restored_context_builder(
                record, llm=adapter, workspace_root=workspace, config=config,
            )
            wire = adapter._build_responses_input(restored._history)
            assert wire[0]["role"] == "user"
            assert wire[0]["content"] == [{"type": "input_text", "text": "Keep this prompt."}]
            assert wire[1:] == [
                {"type": "message", "id": "empty-commentary", "role": "assistant",
                 "content": [], "phase": "commentary"},
                {"type": "message", "id": "visible-commentary", "role": "assistant",
                 "content": [{"type": "output_text", "text": "Work update."}],
                 "phase": "commentary"},
                {"type": "message", "id": "empty-partial", "role": "assistant",
                 "content": [], "phase": "partial_answer"},
                {"type": "message", "id": "visible-final", "role": "assistant",
                 "content": [{"type": "output_text", "text": "Visible answer."}],
                 "phase": "final_answer"},
            ]
            if legacy_snapshot:
                assert "provider_items" not in record.context_snapshot["history"][-1]
                assert restored._history[-1].content == "Visible answer."
                assert wire[0]["id"] == "msg_prompt"
        finally:
            await adapter.aclose()
