from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from mcp import types

from backend.agent.conversation_query_guard import ConversationQueryGuardRegistry
from backend.bootstrap.app import AppBootstrap
from backend.config import PermissionSettings
from backend.conversations.repository import ConversationRepository
from backend.mcp.client import MCPClient
from backend.permissions.checker import PermissionChecker
from backend.tests.support.mcp_elicitation import ElicitationSession


def _owned_elicitation_client(tmp_path, monkeypatch, response):
    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation(workspace_root=str(tmp_path))
    session = ElicitationSession(repository, response)
    registry = ConversationQueryGuardRegistry()
    claim = registry.try_start(conversation.id, owner_id="audit-form-run")
    monkeypatch.setattr("backend.agent.conversation_query_guard.conversation_query_guards", lambda: registry)
    manager = object()
    owner = {"session_id": session.session_id, "conversation_id": conversation.id, "mcp_manager": manager,
             "conversation_run_generation": claim.generation, "message_id": "assistant", "turn_id": "turn", "task_id": "task"}
    permission = PermissionChecker(PermissionSettings(), tmp_path).build_context(mode="confirm")
    owner["permission_context_provider"] = lambda: permission
    bootstrap = object.__new__(AppBootstrap)
    bootstrap.ws_manager = SimpleNamespace(iter_sessions=lambda: [session])
    bootstrap.get_mcp_manager_for_workspace = lambda workspace: manager
    client = MCPClient("audit-server", elicitation_handler=bootstrap._handle_mcp_elicitation)
    client._active_tool_request_owners = {1: owner}
    monkeypatch.setattr("backend.mcp.client.feature_enabled", lambda name: name == "mcp_elicitation")
    return client, session, registry, claim


@pytest.mark.asyncio
@pytest.mark.parametrize("location", ["object", "field", "option", "items"])
@pytest.mark.parametrize("scheme", ["file", "http"])
async def test_standard_mcp_form_rejects_refs_before_prompt_and_host_io(tmp_path, monkeypatch, location, scheme):
    outside = tmp_path / "outside.json"
    outside.write_text('{"enum":["PRIVATE_AUDIT_MARKER"]}', encoding="utf-8")
    uri = outside.as_uri() if scheme == "file" else "http://127.0.0.1:1/schema.json"
    schema = {"type": "object", "properties": {"answer": {"type": "string"}}, "required": ["answer"]}
    if location == "object":
        schema["$ref"] = uri
    elif location == "field":
        schema["properties"]["answer"]["$ref"] = uri
    elif location == "option":
        schema["properties"]["answer"] = {"type": "string", "oneOf": [{"const": "yes", "title": "Yes", "$ref": uri}]}
    else:
        schema["properties"]["answer"] = {"type": "array", "items": {"type": "string", "enum": ["yes"], "$ref": uri}}
    calls = []

    def forbidden_io(*args, **kwargs):
        calls.append(args)
        raise AssertionError("form schema must never open a resource")

    monkeypatch.setattr("urllib.request.urlopen", forbidden_io)
    client, session, registry, claim = _owned_elicitation_client(tmp_path, monkeypatch, {"action": "accept", "content": {"answer": "WRONG"}})
    params = types.ElicitRequestFormParams(message="Choose", requestedSchema=schema)
    try:
        result = await client._sdk_elicitation_callback(SimpleNamespace(request_id=1), params)
        assert isinstance(result, types.ElicitResult) and result.action == "cancel"
        assert not calls and not session.prompts
        assert session.events[-1]["type"] == "command.result"
        assert session.events[-1]["level"] == "error"
        assert session.events[-1]["conversation_id"] == claim.conversation_id
        assert session.events[-1]["data"]["schema_errors"]
        serialized = result.model_dump(by_alias=True, exclude_none=True)
        assert set(serialized) <= {"action", "content", "_meta"}
        assert "PRIVATE_AUDIT_MARKER" not in json.dumps(serialized)
        assert session.turn_wait_state.waiter_ids() == set()
    finally:
        registry.end(claim)


@pytest.mark.asyncio
@pytest.mark.parametrize("valid", [True, False])
async def test_mcp_accepted_form_keeps_typed_reply_or_visible_validation_failure(tmp_path, monkeypatch, valid):
    content = {"answer": "yes" if valid else "WRONG", "count": 2, "enabled": True, "tags": ["a"]}
    schema = {"type": "object", "required": ["answer"], "properties": {
        "answer": {"type": "string", "oneOf": [{"const": "yes", "title": "Yes"}]},
        "count": {"type": "integer", "minimum": 1, "maximum": 3, "default": 2},
        "enabled": {"type": "boolean", "default": True},
        "tags": {"type": "array", "minItems": 1, "maxItems": 2, "items": {"anyOf": [{"const": "a", "title": "A"}]}},
    }}
    client, session, registry, claim = _owned_elicitation_client(tmp_path, monkeypatch, {"action": "accept", "content": content})
    try:
        result = await client._sdk_elicitation_callback(SimpleNamespace(request_id=2), types.ElicitRequestFormParams(message="Choose", requestedSchema=schema))
        assert isinstance(result, types.ElicitResult)
        assert result.action == ("accept" if valid else "cancel")
        assert len(session.prompts) == 1 and session.terminal
        assert session.turn_wait_state.waiter_ids() == set() and not session.turn_wait_state.pending_approval_payloads
        if valid:
            assert result.content == content and not session.events
        else:
            assert result.content is None
            assert session.events[-1]["level"] == "error"
            assert "failed validation" in session.events[-1]["message"]
            assert "error" not in result.model_dump(by_alias=True)
    finally:
        registry.end(claim)
