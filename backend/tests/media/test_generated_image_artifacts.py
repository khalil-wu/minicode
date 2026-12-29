from __future__ import annotations

import base64
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlencode

import pytest
from starlette.requests import Request

from backend.api import auth as api_auth
from backend.artifact.store import ArtifactStore
from backend.conversations.models import ConversationRecord
from backend.services.artifact_service import read_artifact_content
from backend.services.chat_api_service import ChatApiServiceError, generated_artifact_native_payload


def test_generated_image_artifact_preserves_media_type_after_cold_reload(tmp_path) -> None:
    artifact_dir = tmp_path / "artifacts"
    owner = "conv-image-media"
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = ArtifactStore(storage_dir=artifact_dir)
    artifact_id = store.save(
        "UklGRgAAAABXRUJQ",
        source="generated_image",
        type="image",
        media_type="image/webp",
        conversation_id=owner,
        workspace_root=workspace,
    )

    cold_store = ArtifactStore(storage_dir=artifact_dir)
    result = read_artifact_content(
        cold_store,
        SimpleNamespace(find_payload=lambda *_args, **_kwargs: None),
        artifact_id,
        conversation_id=owner,
        workspace_root=str(workspace),
    )
    event = result.to_event()

    assert result.media_type == "image/webp"
    assert event.data["url"].startswith("data:image/webp;base64,")


def test_generated_image_http_payload_is_owner_scoped_and_binary(tmp_path) -> None:
    owner = "conv-image-owner"
    other_owner = "conv-image-other"
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    body = b"\x89PNG\r\n\x1a\nminimal"
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    artifact_id = store.save(
        base64.b64encode(body).decode("ascii"),
        source="generated_image",
        type="image",
        media_type="image/png",
        conversation_id=owner,
        workspace_root=workspace,
    )
    records = {
        owner: ConversationRecord(id=owner, title="Owner", workspace_root=str(workspace)),
        other_owner: ConversationRecord(id=other_owner, title="Other", workspace_root=str(workspace)),
    }
    session = SimpleNamespace(
        artifact_store=store,
        conversation_repo=SimpleNamespace(get_conversation=lambda conversation_id: records.get(conversation_id)),
        session_lifecycle=SimpleNamespace(
            workspace_root_for_conversation=lambda _conversation: str(workspace),
        ),
    )
    ws_manager = SimpleNamespace(get_session=lambda session_id: session if session_id == "session-image" else None)

    actual_body, media_type, file_name = generated_artifact_native_payload(
        session_id="session-image",
        conversation_id=owner,
        artifact_id=artifact_id,
        ws_manager=ws_manager,
    )

    assert actual_body == body
    assert media_type == "image/png"
    assert file_name == f"generated-{artifact_id}.png"
    with pytest.raises(ChatApiServiceError) as denied:
        generated_artifact_native_payload(
            session_id="session-image",
            conversation_id=other_owner,
            artifact_id=artifact_id,
            ws_manager=ws_manager,
        )
    assert denied.value.status_code == 404


def test_generated_image_http_token_is_bound_to_session_conversation_and_artifact(
    monkeypatch,
) -> None:
    monkeypatch.setenv(api_auth.RUNTIME_TOKEN_ENV, "runtime-secret")
    monkeypatch.setattr(api_auth.time, "time", lambda: 1_700_000_000)
    token = api_auth._build_artifact_asset_token(
        "artifact-image-1",
        "session-image-1",
        "conversation-image-1",
        now=1_700_000_000,
    )

    def request_for(conversation_id: str) -> Request:
        query = urlencode({
            "artifact_id": "artifact-image-1",
            "session_id": "session-image-1",
            "conversation_id": conversation_id,
            "asset_token": token,
        }).encode("ascii")
        return Request({
            "type": "http",
            "method": "GET",
            "path": "/api/artifacts/raw",
            "query_string": query,
            "headers": [],
        })

    assert api_auth._is_artifact_asset_token_authorized(request_for("conversation-image-1")) is True
    assert api_auth._is_artifact_asset_token_authorized(request_for("conversation-other")) is False


@pytest.mark.asyncio
async def test_image_save_collision_keeps_the_generated_image_and_the_user_file(tmp_path):
    import base64

    from PIL import Image

    from backend.config import PermissionSettings
    from backend.permissions.checker import PermissionChecker
    from backend.permissions.context import ToolExecutionContext
    from backend.sandbox.policy import SandboxPolicy
    from backend.tools.image_generation_tool import GenerateImageTool

    buffer = BytesIO()
    Image.new("RGB", (2, 2), (34, 102, 153)).save(buffer, format="PNG")
    raw_png = buffer.getvalue()
    encoded_png = base64.b64encode(raw_png).decode("ascii")

    async def observe(collision: bool):
        target = tmp_path / ("collision.png" if collision else "control.png")
        user_fixture = b"independent user save after prepare_image_output\n"
        emitted = []

        async def emit(kind, payload):
            emitted.append({"type": kind, "data": payload})

        class InMemoryProvider:
            def __init__(self, _settings):
                self.closed = False

            async def generate_images(self, *_args, **_kwargs):
                if collision:
                    target.write_bytes(user_fixture)
                return [(encoded_png, "image/png")]

            async def aclose(self):
                self.closed = True

        checker = PermissionChecker(PermissionSettings(), workspace_root=tmp_path)
        permission = checker.build_context(mode="confirm")
        context = ToolExecutionContext(permission=permission, workspace_root=tmp_path,
            sandbox_policy=SandboxPolicy.workspace_default(tmp_path),
            artifact_store=SimpleNamespace(save=lambda *a, **k: None),
            emit_event=emit,
            tool_call_id="audit-image-output", conversation_id="audit-image-chat")
        with patch("backend.tools.image_generation_tool.OpenAIAdapter", InMemoryProvider):
            result = await GenerateImageTool().execute({"prompt": "audit fixture",
                "api_base_url": "http://127.0.0.1:1/v1", "model": "audit-image", "output_path": str(target)}, context)
        actual = target.read_bytes() if target.exists() else None
        return result, actual, user_fixture

    control, control_bytes, _ = await observe(False)
    assert control.status == "success" and control_bytes == raw_png
    assert len(control.images) == 1 and control.images[0]["data"] == encoded_png

    collision, collision_bytes, user_fixture = await observe(True)
    assert collision.is_error is False
    assert collision.status == "partial"
    assert len(collision.images) == 1 and collision.images[0]["data"] == encoded_png
    assert collision_bytes == user_fixture
    assert "could not be saved" in collision.content
