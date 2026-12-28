from types import SimpleNamespace

import pytest
from starlette.websockets import WebSocketState

from backend.agent.attachment_policy import build_attachment_input_plan
from backend.agent.context import ContextBuilder
from backend.agent.message import UserCommand
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.attachments.store import AttachmentStore
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.conversations.repository import ConversationRepository
from backend.permissions.checker import PermissionChecker
from backend.tools.registry import ToolRegistry
from backend.ws.handler import WebSocketSession
from backend.ws.utils import normalize_attachment_payloads, project_public_user_input


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid", [
    None, "reference", ["reference"], [{}], [{"artifact_id": "uploaded"}],
    [{"artifact_id": "uploaded", "file_name": "source.txt", "size_bytes": "10"}],
    [{"artifact_id": "uploaded", "file_name": "source.txt", "source_char_count": -1}],
])
async def test_malformed_attachments_fail_input_without_admitting_text_only_turn(tmp_path, invalid):
    class Socket:
        client_state = WebSocketState.CONNECTED

        def __init__(self):
            self.events = []

        async def send_json(self, payload):
            self.events.append(payload)

    socket = Socket()
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    session = WebSocketSession(session_id="attachment-input", websocket=socket,
        llm=SimpleNamespace(model="controlled"), artifact_store=store,
        tool_registry=ToolRegistry(), permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        config=AppConfig(llm=LLMSettings(api_key="")), mcp_manager=None)
    repository = ConversationRepository(tmp_path / "conversations")
    session.conversation_repo = repository
    record = repository.create_conversation(workspace_root=str(tmp_path))
    session.active_conversation_id = record.id
    try:
        await session.command_dispatcher._handle_command_inner(UserCommand(type="user_message", data={
            "content": "Use the attached source", "attachments": invalid,
            "conversation_id": record.id, "assistant_message_id": "rejected-message",
            "user_message_id": "rejected-user", "client_command_id": "rejected-command",
        }))
        failures = [event for event in socket.events if event["type"] == "error"]
        terminals = [event for event in socket.events if event["type"] == "done"]
        assert failures[-1]["error_code"] == "invalid_attachments"
        assert len(terminals) == 1
        assert terminals[0]["status"] == "failed"
        assert terminals[0]["message_id"] == "rejected-message"
        receipt = next(event for event in socket.events if event["type"] == "command.result")
        assert receipt["client_command_id"] == "rejected-command"
        assert receipt["data"]["admitted"] is False
        assert receipt["data"]["user_message_id"] == "rejected-user"
        assert receipt["data"]["reason"] == "attachments_rejected"
        assert repository.get_conversation(record.id).transcript == []
        assert not session._has_active_run()
    finally:
        await session.session_lifecycle.shutdown(reason="attachment_input_fixture")


def test_valid_duplicate_attachment_references_keep_one_uploaded_identity():
    reference = {"artifact_id": "uploaded", "file_name": "source.txt", "size_bytes": 10}
    assert len(normalize_attachment_payloads([reference, reference])) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("transparent_background", [True, False])
async def test_image_descriptor_survives_admission_and_cold_history_without_changing_native_input(
    tmp_path, transparent_background,
):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository_root = tmp_path / "conversations"
    repository = ConversationRepository(repository_root)
    record = repository.create_conversation(workspace_root=str(workspace))
    pixels = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    descriptor = {"transparentBackground": transparent_background}
    [attachment] = normalize_attachment_payloads([{
        "artifact_id": "image_owned", "file_name": "transparent.png", "kind": "image",
        "media_type": "image/png", "size_bytes": 68, "data": "untrusted-wire-bytes",
        "sourceImage": {**descriptor, "ignored": "unrelated"},
    }])
    assert attachment["sourceImage"] == descriptor
    assert "data" not in attachment
    attachment_root = tmp_path / "attachments"
    store = AttachmentStore(attachment_root)
    store.save(artifact_id=attachment["artifact_id"], content="", native_data=pixels, metadata={
        "conversation_id": record.id, "workspace_root": str(workspace), "attachment": attachment,
    })

    builder = ContextBuilder(conversation_id=record.id, workspace_root=workspace)
    builder._attachment_store = store
    admitted = await builder.start_turn("Inspect the image", AgentState(
        user_message="Inspect the image", conversation_id=record.id,
        workspace_root=workspace, attachments=[attachment],
    ))
    assert admitted.attachment_refs[0]["sourceImage"] == descriptor
    assert admitted.images == [{"media_type": "image/png", "data": pixels, "artifact_id": "image_owned"}]
    snapshot = builder.export_snapshot()
    assert snapshot["history"][-1]["attachment_refs"][0]["sourceImage"] == descriptor
    public_input = project_public_user_input({"content": "Inspect the image", "attachments": [attachment]})
    assert public_input["attachments"][0]["sourceImage"] == descriptor
    repository.append_transcript_message(record.id, {"id": "user-image", "role": "user", **public_input})
    repository.save_context_snapshot(record.id, snapshot)

    cold_record = ConversationRepository(repository_root).get_conversation(record.id)
    assert cold_record.transcript[0]["attachments"][0]["sourceImage"] == descriptor
    assert cold_record.context_snapshot["history"][-1]["attachment_refs"][0]["sourceImage"] == descriptor
    cold_builder = ContextBuilder(conversation_id=record.id, workspace_root=workspace)
    cold_store = AttachmentStore(attachment_root)
    cold_builder._attachment_store = cold_store
    cold_builder.load_snapshot(cold_record.context_snapshot)
    cold_refs = cold_builder.export_snapshot()["history"][-1]["attachment_refs"]
    assert cold_refs[0]["sourceImage"] == descriptor

    without_descriptor = [{key: value for key, value in ref.items() if key != "sourceImage"} for ref in cold_refs]
    for retain_native_media in (False, True):
        restored_input = build_attachment_input_plan(cold_refs, attachment_store=cold_store,
            conversation_id=record.id, workspace_root=str(workspace), retain_native_media=retain_native_media)
        plain_input = build_attachment_input_plan(without_descriptor, attachment_store=cold_store,
            conversation_id=record.id, workspace_root=str(workspace), retain_native_media=retain_native_media)
        assert restored_input == plain_input
        assert restored_input.images[0]["data"] == pixels
        assert "sourceImage" not in restored_input.images[0]
    wrong_owner_input = build_attachment_input_plan(cold_refs, attachment_store=cold_store,
        conversation_id="another-owner", workspace_root=str(workspace), retain_native_media=True)
    assert wrong_owner_input.unavailable == [{"artifact_id": "image_owned", "file_name": "transparent.png"}]
    assert wrong_owner_input.images == []


@pytest.mark.parametrize("source_image", [
    None, "true", 1, [], {}, {"transparentBackground": None},
    {"transparentBackground": "true"}, {"transparentBackground": 1},
    {"transparentBackground": []}, {"unrelated": True},
])
def test_invalid_image_descriptor_is_omitted_at_admission_and_snapshot_restore(source_image):
    reference = {"artifact_id": "uploaded", "file_name": "transparent.png", "kind": "image"}
    attachment = {**reference, "sourceImage": source_image}
    assert normalize_attachment_payloads([attachment]) == normalize_attachment_payloads([reference])
    builder = ContextBuilder()
    builder.load_snapshot({"history": [{"role": "user", "content": "Inspect", "attachment_refs": [attachment]}]})
    assert "sourceImage" not in builder.export_snapshot()["history"][0]["attachment_refs"][0]


@pytest.mark.asyncio
async def test_missing_workspace_rejects_the_correlated_input(tmp_path):
    class Socket:
        client_state = WebSocketState.CONNECTED

        def __init__(self):
            self.events = []

        async def send_json(self, payload):
            self.events.append(payload)

    socket = Socket()
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    session = WebSocketSession(session_id="workspace-input", websocket=socket,
        llm=SimpleNamespace(model="controlled"), artifact_store=store,
        tool_registry=ToolRegistry(), permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        config=AppConfig(llm=LLMSettings(api_key="")), mcp_manager=None)
    repository = ConversationRepository(tmp_path / "conversations")
    session.conversation_repo = repository
    record = repository.create_conversation(workspace_root=str(tmp_path))
    session.active_conversation_id = record.id
    try:
        await session.command_dispatcher._handle_command_inner(UserCommand(type="user_message", data={
            "content": "Keep this draft", "conversation_id": record.id,
            "workspace_root": str(tmp_path / "missing"), "client_command_id": "workspace-command",
            "user_message_id": "workspace-user", "assistant_message_id": "workspace-assistant",
        }))
        receipt = next(event for event in socket.events if event["type"] == "command.result")
        assert receipt["client_command_id"] == "workspace-command"
        assert receipt["data"]["admitted"] is False
        assert receipt["data"]["user_message_id"] == "workspace-user"
        assert receipt["data"]["reason"] == "workspace_activation_failed"
        assert repository.get_conversation(record.id).transcript == []
    finally:
        await session.session_lifecycle.shutdown(reason="workspace_input_fixture")
