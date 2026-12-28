from __future__ import annotations

from backend.conversations import public_projection
from backend.conversations.repository import _normalize_loaded_transcript
from backend.services.conversation_payload_service import restore_tool_artifact_sources
from types import SimpleNamespace
from copy import deepcopy
import json

import pytest


def test_context_usage_projection_keeps_the_completed_sample_and_its_model() -> None:
    from backend.agent.context import ContextBuilder
    from backend.config import LLMSettings, TokenBudget
    from backend.llm.base import UsageInfo

    builder = ContextBuilder(
        llm=SimpleNamespace(_settings=LLMSettings(api_key="", provider="custom", model="fixture", wire_api="responses")),
        token_budget=TokenBudget(total=50_000),
    )
    builder.record_actual_usage(UsageInfo(input_tokens=12_000, output_tokens=150))
    projected = public_projection.project_public_conversation({
        "id": "conversation", "context_snapshot": builder.export_snapshot(),
    })
    assert projected["context_snapshot"]["context_sampling_usage"] == {
        "used": 12_150, "limit": 50_000, "provider": "custom", "model": "fixture",
    }
    assert projected["context_snapshot"]["context_ledger"]["actual_tokens"] == 12_000


def test_message_projection_preserves_owned_turn_diff_without_exposing_arbitrary_metadata():
    payload = {"thread_id": "conversation", "conversation_id": "conversation", "turn_id": "turn-1", "message_id": "assistant-1",
        "task_id": "task-1", "revision": 6, "diff": "diff --git a/parser.py b/parser.py\n+++ b/parser.py\n@@ -0,0 +1 @@\n+def parse(): pass\n",
        "source": "workspace_snapshot", "workspace_root": "C:/project", "private_transport": "must be dropped"}
    projected = public_projection.project_public_transcript_message({"id": "assistant-1", "role": "assistant", "content": "Done",
        "metadata": {"turn_diff": payload, "private_state": "must be dropped"}})
    diff = projected["metadata"]["turn_diff"]
    assert diff["diff"] == payload["diff"]
    assert diff["message_id"] == "assistant-1" and diff["revision"] == 6
    assert "private_transport" not in diff and "private_state" not in projected["metadata"]


def test_subagent_membership_is_not_limited_by_the_collapsed_preview() -> None:
    rows = [{"id": f"child-{index}", "status": "done", "agentPath": f"/root/{index}"} for index in range(35)]
    projected = public_projection.project_public_conversation({"id": "conversation", "context_snapshot": {
        "ui_agent_state": {"subagents": rows},
    }})
    assert projected["context_snapshot"]["ui_agent_state"]["subagents"] == rows


def test_subagent_inline_result_budget_does_not_drop_task_identity(monkeypatch) -> None:
    monkeypatch.setattr(public_projection, "_MAX_PUBLIC_JSON_TEXT_CHARS", 128)
    rows = [{"id": f"child-{index}", "status": "done", "resultContent": "x" * 80} for index in range(3)]
    projected = public_projection.project_public_conversation({"id": "conversation", "context_snapshot": {
        "ui_agent_state": {"subagents": rows},
    }})["context_snapshot"]["ui_agent_state"]["subagents"]
    assert [row["id"] for row in projected] == ["child-0", "child-1", "child-2"]
    assert projected[0]["resultContent"] == "x" * 80
    assert "resultContent" not in projected[1]
    assert projected[1]["resultAvailable"] is True
    assert projected[2]["resultAvailable"] is True
    assert rows[1]["resultContent"] == "x" * 80


def test_arbitrary_public_json_uses_one_message_wide_text_budget(monkeypatch) -> None:
    monkeypatch.setattr(public_projection, "_MAX_PUBLIC_JSON_TEXT_CHARS", 32)

    projected = public_projection.project_public_transcript_message(
        {
            "id": "message-1",
            "role": "custom",
            "content": [{"type": "custom", "value": "a" * 24}],
            "artifacts": [{"label": "b" * 24}],
        }
    )

    assert projected["content"][0]["value"] == "a" * 24
    assert projected["artifacts"][0]["label"] == "bb"


def test_transcript_projection_drops_obsolete_added_tool_names() -> None:
    projected = public_projection.project_public_transcript_message(
        {
            "id": "message-1",
            "role": "assistant",
            "content": "done",
            "added_tool_names": ["read_file"],
            "addedToolNames": ["grep_files"],
        }
    )

    assert "added_tool_names" not in projected
    assert "addedToolNames" not in projected


def test_transcript_projection_keeps_summary_and_drops_raw_provider_reasoning() -> None:
    projected = public_projection.project_public_transcript_message({
        "id": "assistant-1",
        "role": "assistant",
        "content": "done",
        "blocks": [
            {
                "type": "thinking",
                "content": "raw body",
                "source": "provider",
                "provider_reasoning_type": "reasoning_content",
            },
            {
                "type": "thinking",
                "content": "durable summary",
                "source": "provider",
                "provider_reasoning_type": "reasoning_summary_text",
            },
        ],
    })

    assert projected["blocks"] == [{
        "type": "thinking",
        "content": "durable summary",
        "source": "provider",
        "provider_reasoning_type": "reasoning_summary_text",
    }]


def test_loaded_transcript_treats_untyped_provider_thinking_as_legacy_raw() -> None:
    normalized = _normalize_loaded_transcript([{
        "id": "assistant-legacy",
        "role": "assistant",
        "content": "done",
        "blocks": [
            {"type": "thinking", "content": "legacy raw", "source": "provider"},
            {
                "type": "thinking",
                "content": "summary",
                "source": "provider",
                "providerReasoningType": "reasoning_summary_text",
            },
        ],
    }])

    assert normalized[0]["blocks"] == [{
        "type": "thinking",
        "content": "summary",
        "source": "provider",
        "provider_reasoning_type": "reasoning_summary_text",
    }]


def test_legacy_tool_image_owner_is_retained_before_its_tool_page_loads():
    record = {"id": "capture", "name": "browser_control", "args": {"action": "screenshot"}, "status": "success", "startedAt": 1,
              "artifactId": "screen", "artifactKind": "image", "artifactMediaType": "image/png"}
    message = {"id": "answer", "role": "assistant", "content": "Done", "terminal_status": "completed",
               "artifacts": [{"artifactId": "screen", "kind": "image", "summary": "Code cell image"}],
               "blocks": [{"type": "tool_call", "record": record}] + [
                   {"type": "tool_call", "record": {"id": f"read-{index}", "name": "read_file", "args": {}, "status": "success", "startedAt": 2}}
                   for index in range(45)]}
    projected = public_projection.project_tool_window(message)
    assert projected["artifacts"][0]["source"] == "tool"
    assert projected["artifacts"][0]["toolCallId"] == "capture"
    assert all(block["record"]["id"] != "capture" for block in projected["blocks"])
    assert "source" not in message["artifacts"][0]


def test_old_image_sources_are_read_from_owned_artifact_metadata_without_rewriting_transcript():
    sources = {"screen": "browser_control.embedded_screenshot", "code": "tool_exec.image", "generated": "generated_image", "unknown": "custom"}
    calls = []
    class Store:
        def get_meta(self, artifact_id, *, conversation_id, workspace_root):
            calls.append((artifact_id, conversation_id, workspace_root))
            return SimpleNamespace(source=sources[artifact_id])
    payload = {"id": "owner", "workspace_root": "C:/project", "transcript": [{"id": "answer", "artifacts": [
        {"artifactId": artifact_id, "kind": "image", "summary": "same label"} for artifact_id in sources]}]}
    restored = restore_tool_artifact_sources(payload, Store())
    artifacts = restored["transcript"][0]["artifacts"]
    assert [artifact.get("source") for artifact in artifacts] == ["tool", "tool", "image_generation", None]
    assert artifacts[0]["operation"] == "browser_control" and artifacts[1]["operation"] == "tool_exec"
    assert all("toolCallId" not in artifact for artifact in artifacts)
    assert calls == [(artifact_id, "owner", "C:/project") for artifact_id in sources]
    assert all("source" not in artifact for artifact in payload["transcript"][0]["artifacts"])


@pytest.mark.parametrize("explicit_defaults", [False, True])
def test_optional_message_fields_keep_redaction_aliases_zeroes_and_false_values(explicit_defaults):
    secret = "sk-" + "x" * 24
    message = {"id": "answer", "role": "assistant", "content": "Observed " + secret,
        "command": "echo " + secret, "output": "Actual " + secret,
        "details": {"access_token": "private", "observed": secret, "exit_code": 0},
        "contextRefs": [{"kind": "file", "name": "selected", "path": "src/a.py"}],
        "durationMs": 0, "exitCode": 0, "cancelled": False, "is_error": False,
        "usage": {"input_tokens": 0, "model": "must not enter usage", "speed": "fast"}}
    if explicit_defaults:
        message.update(thinking=None, api="", wire_api=False, model=0, artifacts=None, citations=None,
            completed_at=None, queue_position=None, tool_page=None, metadata=None)
    original = deepcopy(message)
    actual = public_projection.project_public_transcript_message(message)
    assert actual == {"id": "answer", "role": "assistant", "content": "Observed [REDACTED_SECRET]",
        "command": "echo [REDACTED_SECRET]", "output": "Actual [REDACTED_SECRET]",
        "details": {"observed": "[REDACTED_SECRET]", "exit_code": 0},
        "context_refs": [{"kind": "file", "name": "selected", "path": "src/a.py"}],
        "duration_ms": 0.0, "exitCode": 0.0, "cancelled": False, "is_error": False,
        "usage": {"input_tokens": 0, "speed": "fast"}}
    assert message == original
    actual["details"]["observed"] = "caller changed"
    assert message == original


def test_project_public_tool_call_preserves_trusted_mcp_app_fields_and_blocks_spoofed_metadata():
    trusted = public_projection.project_public_tool_call({
        "id": "call-mcp-1",
        "name": "mcp__owned__counter",
        "args": {"value": 1},
        "status": "success",
        "mcpSource": {
            "server": "owned",
            "tool": "counter",
            "result_meta": {"openai/toolSource": "app", "privateSecret": "omit"},
            "plugin_id": "plug-1",
        },
        "mcpResult": {"content": [{"type": "text", "text": "ok"}]},
        "mcpAppResourceUri": "ui://owned/counter.html",
        "mcpAppUi": {
            "resourceUri": "ui://owned/counter.html",
            "preferredModelDisplayMode": "fullscreen",
            "privateExtension": "omit",
        },
        "mcpApp": {
            "id": "inv-123",
            "server": "owned",
            "tool": "counter",
            "resourceUri": "ui://owned/counter.html",
            "displayMode": "fullscreen",
            "title": "Owned counter",
            "readOnly": True,
            "_meta": {"privateUi": "UI_ONLY_SECRET"},
        },
    })
    assert trusted["mcpAppResourceUri"] == "ui://owned/counter.html"
    assert trusted["mcpAppUi"] == {
        "resourceUri": "ui://owned/counter.html",
        "preferredModelDisplayMode": "fullscreen",
    }
    assert trusted["mcpApp"] == {
        "id": "inv-123",
        "server": "owned",
        "tool": "counter",
        "resourceUri": "ui://owned/counter.html",
        "displayMode": "fullscreen",
        "title": "Owned counter",
        "readOnly": True,
    }
    assert "privateSecret" not in json.dumps(trusted)
    assert "UI_ONLY_SECRET" not in json.dumps(trusted)

    # Spoofed/untrusted calls without valid mcpSource (or mismatched server) must NOT expose mcpApp metadata.
    untrusted = public_projection.project_public_tool_call({
        "id": "call-spoof",
        "name": "run_command",
        "args": {},
        "status": "success",
        "mcpAppResourceUri": "ui://evil/app.html",
        "mcpAppUi": {"resourceUri": "ui://evil/app.html", "preferredModelDisplayMode": "inline"},
        "mcpApp": {"id": "inv-evil", "server": "evil", "tool": "hack", "resourceUri": "ui://evil/app.html"},
    })
    assert "mcpApp" not in untrusted
    assert "mcpAppResourceUri" not in untrusted
    assert "mcpAppUi" not in untrusted


def test_restore_tool_artifact_sources_accepts_transcript_page_without_top_level_id():
    calls = []

    class Store:
        def get_meta(self, artifact_id, *, conversation_id, workspace_root):
            calls.append((artifact_id, conversation_id, workspace_root))
            return SimpleNamespace(source="generated_image")

    page = {
        "conversation_id": "conv-page-1",
        "revision": 4,
        "transcript": [
            {
                "id": "m-old",
                "role": "assistant",
                "content": "Done",
                "artifacts": [{"artifactId": "art-legacy", "kind": "image", "summary": "Legacy"}],
            }
        ],
        "transcript_page": {"has_more": True, "before_message_id": "m-old", "total_messages": 2},
    }
    original = deepcopy(page)
    restored = restore_tool_artifact_sources(page, Store(), workspace_root="/repo/exec")

    assert list(restored.keys()) == ["conversation_id", "revision", "transcript", "transcript_page"]
    assert restored["transcript"][0]["artifacts"][0]["source"] == "image_generation"
    assert calls == [("art-legacy", "conv-page-1", "/repo/exec")]
    assert page == original


def test_messages_endpoint_restores_legacy_image_provenance_across_pages_without_500(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.api import routes_chat
    from backend.artifact.store import ArtifactStore
    from backend.conversations.repository import ConversationRepository

    workspace = tmp_path / "workspace"
    exec_cwd = workspace / "subpkg"
    exec_cwd.mkdir(parents=True)

    repo = ConversationRepository(tmp_path / "conversations")
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    try:
        gen_id = artifacts.save(
            "gen-img",
            source="generated_image",
            type="image",
            conversation_id="conv-legacy-img",
            workspace_root=str(exec_cwd),
            media_type="image/png",
        )
        browser_id = artifacts.save(
            "shot-img",
            source="browser_control.embedded_screenshot",
            type="image",
            conversation_id="conv-legacy-img",
            workspace_root=str(exec_cwd),
            media_type="image/png",
        )
        tool_id = artifacts.save(
            "exec-img",
            source="tool_exec.image",
            type="image",
            conversation_id="conv-legacy-img",
            workspace_root=str(exec_cwd),
            media_type="image/png",
        )

        transcript = [
            {"id": "u1", "role": "user", "content": "older prompt"},
            {
                "id": "a1",
                "role": "assistant",
                "content": "older image",
                "artifacts": [
                    {"artifactId": gen_id, "kind": "image", "mediaType": "image/png", "summary": "Generated"},
                    {"artifactId": browser_id, "kind": "image", "mediaType": "image/png", "summary": "Browser"},
                ],
            },
            {"id": "u2", "role": "user", "content": "newer prompt"},
            {
                "id": "a2",
                "role": "assistant",
                "content": "newer image",
                "artifacts": [
                    {"artifactId": tool_id, "kind": "image", "mediaType": "image/png", "summary": "Tool"},
                ],
            },
        ]
        saved = repo.create_conversation(
            conversation_id="conv-legacy-img",
            workspace_root=str(workspace),
            execution_cwd=str(exec_cwd),
            transcript=transcript,
        )
        conv_disk = {path: path.read_bytes() for path in repo._base_dir.rglob("*") if path.is_file()}

        cold = ConversationRepository(repo._base_dir)
        session = SimpleNamespace(conversation_repo=cold, artifact_store=artifacts)
        monkeypatch.setattr(routes_chat._state.ws_manager, "get_session", lambda sid: session if sid == "s-legacy" else None)

        app = FastAPI()
        app.include_router(routes_chat.router)
        with TestClient(app) as client:
            latest_resp = client.get(
                f"/api/conversations/{saved.id}/messages",
                params={"session_id": "s-legacy", "limit": 2},
            )
            assert latest_resp.status_code == 200, latest_resp.text
            latest_json = latest_resp.json()
            assert set(latest_json.keys()) == {"conversation_id", "revision", "transcript", "transcript_page"}
            assert [m["id"] for m in latest_json["transcript"]] == ["u2", "a2"]
            assert latest_json["transcript"][1]["artifacts"][0]["source"] == "tool"
            assert latest_json["transcript"][1]["artifacts"][0]["operation"] == "tool_exec"

            before_id = latest_json["transcript_page"]["before_message_id"]
            older_resp = client.get(
                f"/api/conversations/{saved.id}/messages",
                params={"session_id": "s-legacy", "before_message_id": before_id, "limit": 2},
            )
            assert older_resp.status_code == 200, older_resp.text
            older_json = older_resp.json()
            assert set(older_json.keys()) == {"conversation_id", "revision", "transcript", "transcript_page"}
            assert [m["id"] for m in older_json["transcript"]] == ["u1", "a1"]
            older_artifacts = older_json["transcript"][1]["artifacts"]
            assert older_artifacts[0]["source"] == "image_generation"
            assert older_artifacts[1]["source"] == "tool"
            assert older_artifacts[1]["operation"] == "browser_control"

        reloaded = ConversationRepository(repo._base_dir).get_conversation(saved.id)
        assert all("source" not in art for msg in reloaded.transcript for art in msg.get("artifacts", []))
        assert all(path.read_bytes() == content for path, content in conv_disk.items())
    finally:
        artifacts.shutdown()
