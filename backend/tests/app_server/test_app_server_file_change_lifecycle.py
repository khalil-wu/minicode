"""Codex 37103d7f01e82162472c6fba7b4088d5a1303321, app-server/tests/suite/v2/turn_start.rs:
one prepared file change before review, with separate optional patch updates.
"""
import json

import pytest

from backend.agent.runtime import AgentRuntime
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_permissions_and_rename import _RpcHarness
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.tests.harness.test_harness_native_tool_protocol import PATCH, completed, patch_events


@pytest.mark.asyncio
@pytest.mark.parametrize("decision,streaming", [("accept", True), ("decline", False), (None, False)])
async def test_file_change_starts_once_with_prepared_changes(tmp_path, monkeypatch, decision, streaming):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    runtime = AgentRuntime(metrics_file=tmp_path / "runtime" / "metrics.jsonl", enable_lease_heartbeat=False)
    monkeypatch.setattr("backend.agent.runtime.default_runtime", lambda: runtime)
    result = workspace / "result.txt"
    empty = workspace / "empty.txt"
    content = '中文 😀 "quoted" C:\\repo\\file\n\n'
    expected = [
        {"path": "empty.txt", "kind": {"type": "add"}, "diff": ""},
        {"path": "result.txt", "kind": {"type": "add"}, "diff": content},
    ]

    async def respond(request, _reader, writer):
        assert (request.method, request.path) == ("POST", "/v1/responses")
        assert "authorization" not in request.headers
        assert request.index in (1, 2)
        batch = patch_events(duplicate_done=True) if request.index == 1 else [completed([], text="Reviewed.")]
        await send_sse(writer, batch)

    try:
        async with http_endpoint(respond) as endpoint:
            settings.write_text(json.dumps({
                "projects": {str(workspace): {"trust_level": "trusted"}},
                "features": {"hooks": False, "memories": False, "apply_patch_streaming_events": streaming},
                "permissions": {"require_diff_review": ["apply_patch"]} if decision else {
                    "require_diff_review": [], "auto_allow": ["apply_patch"],
                },
                "agent": {"code_mode_only": False, "max_iterations": 3},
                "model": "gpt-5.5", "model_provider": "patch_fixture",
                "model_providers": {"patch_fixture": {
                    "name": "Patch fixture", "base_url": endpoint.url + "/v1", "wire_api": "responses",
                    "requires_openai_auth": False, "supports_websockets": False,
                }},
            }))
            service = AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=workspace)
            harness = _RpcHarness(service)
            at_review = []

            async def review(request):
                at_review.append(await harness.call("thread/read", {"threadId": tid, "includeTurns": True}))
                await harness.send_client_reply(request["id"], result={"decision": decision or "decline"})

            harness._server_request_handler = review
            await harness.start()
            try:
                thread = await harness.call("thread/start", {
                    "cwd": str(workspace), "modelProvider": "patch_fixture",
                    "approvalPolicy": "on-request", "permissionMode": "confirm" if decision else "auto",
                    "sandboxPolicy": {"type": "workspaceWrite", "networkAccess": False,
                                      "excludeTmpdirEnvVar": True, "excludeSlashTmp": True},
                })
                tid = thread["thread"]["id"]
                turn = await harness.run_turn(tid, "Add the fixture files.")
            finally:
                await harness.close()
                await service.shutdown()
    finally:
        runtime.close(release_lease=True)

    terminal, = [m["params"]["turn"] for m in harness.notifications if m["method"] == "turn/completed"]
    assert terminal["status"] == "completed", terminal.get("error")
    assert len(endpoint.requests) == 2, [m.get("method") for m in harness.transport.all_messages]
    pair = [item for item in endpoint.requests[1].body["input"] if item.get("call_id") == "call-1"]
    assert [item["type"] for item in pair] == ["custom_tool_call", "custom_tool_call_output"]
    assert pair[0]["input"] == PATCH
    if decision == "decline":
        assert not result.exists() and not empty.exists()
        assert "rejected" in pair[1]["output"]
    else:
        assert "Applied patch" in pair[1]["output"]
        assert result.read_text() == content and empty.read_bytes() == b""

    messages = harness.transport.all_messages
    lifecycle = [m for m in messages if m.get("params", {}).get("item", {}).get("type") == "fileChange"]
    assert [m["method"] for m in lifecycle] == ["item/started", "item/completed"]
    start, end = lifecycle
    for msg in lifecycle:
        params = msg["params"]
        assert (params["threadId"], params["turnId"], params["item"]["id"]) == (tid, turn, "call-1")
    item = start["params"]["item"]
    assert item["status"] == "inProgress" and item["changes"] == expected
    assert end["params"]["item"]["startedAtMs"] == item["startedAtMs"]
    assert end["params"]["item"]["aggregatedOutput"] == pair[1]["output"]
    updates = [m["params"] for m in messages if m.get("method") == "item/fileChange/patchUpdated"]
    assert bool(updates) == streaming
    if streaming:
        assert all((p["threadId"], p["turnId"], p["itemId"]) == (tid, turn, "call-1") for p in updates)
        assert updates[-1]["changes"] == expected
    assert len(harness.server_requests) == len(at_review) == int(decision is not None)
    if decision:
        request, = harness.server_requests
        assert request["method"] == "item/fileChange/requestApproval" and request["params"]["itemId"] == "call-1"
        resolved, = [m for m in messages if m.get("method") == "serverRequest/resolved"]
        assert resolved["params"] == {"threadId": tid, "requestId": request["id"]}
        assert messages.index(start) < messages.index(request) < messages.index(resolved) < messages.index(end)
        pending, = [it for it in at_review[0]["thread"]["turns"][-1]["items"] if it["id"] == "call-1"]
        assert pending["status"] == "inProgress" and pending["changes"] == expected
