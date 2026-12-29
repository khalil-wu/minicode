from __future__ import annotations

import json

import pytest

from backend.agent.context import ContextBuilder
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import build_restored_context_builder, response_item_to_llm_message_and_v2
from backend.config import AppConfig, FeatureFlags, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.compaction_v2 import retained_input
from backend.llm.openai_adapter import OpenAIAdapter
from backend.tests.support.app_server_session import RecordingSession


@pytest.mark.asyncio
async def test_retain_client_developer_messages_inject_export_restore_and_compaction(tmp_path, monkeypatch):
    repo = ConversationRepository(str(tmp_path / "dev_retain.db"))
    service = AppServerService(repository=repo, default_workspace=tmp_path)
    sess = RecordingSession()

    # 1) Feature flag enabled -> thread/injectItems marks client_authored=True
    adapter = OpenAIAdapter(LLMSettings(api_key="test-key", base_url="http://127.0.0.1:9/v1", model="gpt-5"))
    cfg_on = AppConfig(
        llm=LLMSettings(api_key="test-key"),
        feature_flags=FeatureFlags(flags={"retain_client_developer_messages": True}),
    )
    conv_on = repo.create_conversation(title="dev-on", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))
    monkeypatch.setattr("backend.config.load_config", lambda **_kwargs: cfg_on)
    monkeypatch.setattr("backend.app_server.extended_handlers.load_config", lambda **_kwargs: cfg_on)
    await service.handle_thread_inject_items(
        {
            "threadId": conv_on.id,
            "items": [
                {
                    "type": "message",
                    "role": "developer",
                    "content": [{"type": "input_text", "text": "Client policy: preserve exact invariant."}],
                }
            ],
        },
        sess,
    )
    saved_on = repo.get_conversation(conv_on.id)
    restored_on = build_restored_context_builder(saved_on, llm=adapter, workspace_root=tmp_path, config=cfg_on)
    dev_msgs_on = [m for m in restored_on._history if m.role == "developer"]
    assert len(dev_msgs_on) == 1
    assert dev_msgs_on[0].client_authored is True

    # Snapshot round-trip preserves client_authored=True
    exported = restored_on.export_snapshot()
    reloaded = ContextBuilder(conversation_id=conv_on.id, workspace_root=tmp_path)
    reloaded.load_snapshot(exported)
    reloaded_devs = [m for m in reloaded._history if m.role == "developer"]
    assert len(reloaded_devs) == 1 and reloaded_devs[0].client_authored is True

    # Native V2 compaction retains the restored client_authored developer message when flag is on
    retained_v2 = retained_input(
        adapter,
        reloaded._history,
        retain_client_developer_messages=True,
    )
    assert any(
        item.get("role") == "developer"
        and "preserve exact invariant" in json.dumps(item)
        for item in retained_v2
    )

    # 2) Feature flag disabled -> plain injected developer has client_authored=False
    cfg_off = AppConfig(
        llm=LLMSettings(api_key="test-key"),
        feature_flags=FeatureFlags(flags={"retain_client_developer_messages": False}),
    )
    conv_off = repo.create_conversation(title="dev-off", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))
    monkeypatch.setattr("backend.config.load_config", lambda **_kwargs: cfg_off)
    monkeypatch.setattr("backend.app_server.extended_handlers.load_config", lambda **_kwargs: cfg_off)
    await service.handle_thread_inject_items(
        {
            "threadId": conv_off.id,
            "items": [
                {
                    "type": "message",
                    "role": "developer",
                    "content": [{"type": "input_text", "text": "Transient non-retained developer note."}],
                }
            ],
        },
        sess,
    )
    saved_off = repo.get_conversation(conv_off.id)
    restored_off = build_restored_context_builder(saved_off, llm=adapter, workspace_root=tmp_path, config=cfg_off)
    dev_msgs_off = [m for m in restored_off._history if m.role == "developer"]
    assert len(dev_msgs_off) == 1
    assert dev_msgs_off[0].client_authored is False

    # 3) Explicit metadata.client_authored=True is ALWAYS honored and stripped from provider wire items
    explicit_msg, _ = response_item_to_llm_message_and_v2(
        {
            "type": "message",
            "role": "developer",
            "content": [{"type": "input_text", "text": "Explicit canonical provenance"}],
            "metadata": {"client_authored": True},
        },
        retain_client_developer_messages=False,
    )
    assert explicit_msg is not None
    assert explicit_msg.client_authored is True
    assert all("metadata" not in item for item in explicit_msg.provider_items)
