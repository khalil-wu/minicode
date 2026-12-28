"""Review admission exercises the real SDK, Responses adapter and shell lifecycle."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from dataclasses import replace
import json
import subprocess

import httpx
import pytest

from backend.agent.review_task import REVIEW_FALLBACK_MESSAGE, REVIEW_PROMPT, review_exit_messages
from backend.agent.runtime import AgentRuntime
from backend.app_server.protocol import JsonRpcError
from backend.app_server.service import AppServerService, _synthesize_clean_snapshot_from_transcript
from backend.app_server.turn_bridge import build_restored_context_builder
from backend.config import AgentSettings, AppConfig, LLMSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.conversations.repository import ConversationRepository
from backend.llm.openai_adapter import OpenAIAdapter
from backend.memory.settings import MemorySettings
from backend.sdk import SDKSession


class RPC:
    def __init__(self):
        self.events = []
        self.requests = []

    async def notify(self, method, params):
        self.events.append({"method": method, "params": deepcopy(params)})

    async def request(self, method, params, **kwargs):
        self.requests.append({"method": method, "params": deepcopy(params)})
        raise AssertionError("ReviewTask must never ask the client for tool approval")


def _response(text=None, call=None):
    item = ({"type": "function_call", "id": "fc-review", "call_id": "call-review", "name": "exec_command",
             "arguments": json.dumps(call), "status": "completed"} if call else
            {"id": "msg-review", "type": "message", "role": "assistant", "phase": "final_answer", "status": "completed",
             "content": [{"type": "output_text", "text": text, "annotations": []}]})
    response = {"id": "response-review", "object": "response", "status": "completed", "model": "gpt-5.4", "output": [item]}
    frames = [
        {"type": "response.created", "response": {**response, "status": "in_progress", "output": []}},
        {"type": "response.output_item.added", "output_index": 0,
         "item": {**item, "arguments": "", "status": "in_progress"} if call else {**item, "content": [], "status": "in_progress"}},
    ]
    frames.append({"type": "response.function_call_arguments.delta", "item_id": item["id"], "output_index": 0,
                   "delta": item["arguments"]} if call else
                  {"type": "response.output_text.delta", "item_id": item["id"], "output_index": 0, "content_index": 0, "delta": text})
    frames.extend([{"type": "response.output_item.done", "output_index": 0, "item": item},
                   {"type": "response.completed", "response": response}])
    return b"".join(("data: " + json.dumps(frame) + "\n\n").encode() for frame in frames)


def _config(monkeypatch, tmp_path):
    runtime = AgentRuntime(metrics_file=tmp_path / "runtime/metrics.jsonl", enable_lease_heartbeat=False)
    monkeypatch.setattr("backend.agent.runtime.default_runtime", lambda: runtime)
    settings = LLMSettings(provider="custom", model="gpt-5.4", api_key="local-review-fixture",
                           base_url="https://review.test/v1", wire_api="responses", responses_websocket=False)
    user_config = tmp_path / "codex-home/config.toml"
    user_config.parent.mkdir()
    user_config.write_text('web_search = "disabled"\n')
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(user_config)), {"web_search": "disabled"}),))
    config = AppConfig(llm=settings, config_layer_stack=stack, agent=AgentSettings(code_mode_only=False, max_iterations=4),
                       memories=MemorySettings(generate_memories=False, use_memories=False),
                       review_model="gpt-5.4-review")
    monkeypatch.setattr("backend.config.load_config", lambda **_: config)
    return config, runtime


async def _finish(service, thread_id, result):
    active = service._active_turn_for_thread(thread_id)
    assert active is not None and active.turn_id == result["turn"]["id"]
    await asyncio.wait_for(asyncio.shield(active.task), 20)
    return active


@pytest.mark.asyncio
@pytest.mark.parametrize("target", [
    {"type": "custom", "instructions": "Review the owned fixture"},
    {"type": "commit", "sha": "unresolved-commit", "title": "Owned commit"},
    {"type": "uncommittedChanges"},
])
async def test_review_uses_real_tool_loop_and_preserves_parent_history(tmp_path, monkeypatch, target):
    config, runtime = _config(monkeypatch, tmp_path)
    workspace = tmp_path / "not-a-git-repository"
    workspace.mkdir()
    (workspace / "AGENTS.md").write_text("REVIEW_AGENTS_SENTINEL: use the existing fixture.\n")
    (workspace / "owned.txt").write_text("REVIEW_PRIVATE_TOOL_OUTPUT\n")
    requests, captures = [], []
    findings = ([{"title": "[P1] Fix owned fixture", "body": "The fixture needs a deliberate fix.",
                  "confidence_score": 0.8, "priority": 1,
                  "code_location": {"absolute_file_path": str(workspace / "owned.txt"), "line_range": {"start": 1, "end": 1}}}]
                if target["type"] == "custom" else [])
    output = {"findings": findings, "overall_correctness": "patch is correct",
              "overall_explanation": "Owned review complete", "overall_confidence_score": 0.9}
    response_text = ("Owned review complete" if target["type"] == "uncommittedChanges" else
                     f"```json\n{json.dumps(output)}\n```" if target["type"] == "commit" else json.dumps(output))
    real_query = SDKSession.query

    async def observed_query(owner, message, **kwargs):
        captures.append({"message": message, "history": deepcopy(owner.context_builder.export_snapshot()["history"]),
                         "config": owner._query_kwargs["config"], "grants": owner._query_kwargs["permission_grants"],
                         "context": kwargs["run_context"]})
        async for event in real_query(owner, message, **kwargs):
            yield event

    monkeypatch.setattr(SDKSession, "query", observed_query)

    async def transport(request):
        assert request.url.host == "review.test" and request.url.path == "/v1/responses"
        body = json.loads(request.content)
        requests.append(body)
        review = "# Review guidelines:" in json.dumps(body)
        calls = [item for item in body.get("input", []) if item.get("type") == "function_call_output"]
        if review and not calls:
            data = _response(call={"cmd": "cat owned.txt", "yield_time_ms": 1000, "max_output_tokens": 200})
        elif review:
            assert "REVIEW_PRIVATE_TOOL_OUTPUT" in json.dumps(calls)
            data = _response(text=response_text)
        else:
            assert "REVIEW_PRIVATE_TOOL_OUTPUT" not in json.dumps(body)
            data = _response(text="Parent accepted")
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=data, request=request)

    repository = ConversationRepository(base_dir=tmp_path / "repository")
    rpc = RPC()
    async with httpx.AsyncClient(transport=httpx.MockTransport(transport)) as client:
        adapters = []

        def factory(selected):
            adapter = OpenAIAdapter(selected.llm, http_client=client)
            adapters.append(adapter)
            return adapter

        service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=factory)
        try:
            tid = (await service.handle_thread_start({"cwd": str(workspace), "approvalPolicy": "on-request",
                   "sandbox": "danger-full-access", "baseInstructions": "REVIEW_PARENT_BASE",
                   "developerInstructions": "REVIEW_PARENT_DEVELOPER"}, rpc))["thread"]["id"]
            await _finish(service, tid, await service.handle_turn_start({"threadId": tid, "input": "REVIEW_PARENT_USER"}, rpc))
            before = repository.get_conversation(tid)
            parent_history = deepcopy(before.context_snapshot["history"])
            parent_policy = deepcopy(before.context_snapshot["app_server_policy"])
            parent_selection = deepcopy(before.model_selection)
            rpc.events.clear()
            result = await service.handle_review_start({"threadId": tid, "target": target}, rpc)
            active = await _finish(service, tid, result)
            assert active.task_kind == "review" and active.accepting_steer is False
            assert result["reviewThreadId"] == tid and result["turn"]["status"] == "inProgress"
            review_requests = requests[1:]
            assert len(review_requests) == 2
            for request in review_requests:
                encoded = json.dumps(request)
                assert "REVIEW_PARENT_USER" not in encoded and "REVIEW_PARENT_BASE" not in encoded
                assert "REVIEW_PARENT_DEVELOPER" in encoded and "REVIEW_AGENTS_SENTINEL" in encoded
                assert request["model"] == "gpt-5.4-review"
                names = {tool.get("name") for tool in request.get("tools", [])}
                assert not names & {"spawn_agent", "create_goal", "get_goal", "update_goal", "web_search"}
                assert "view_image" in names
            assert review_requests[0]["input"][0]["content"][0]["text"] == REVIEW_PROMPT
            initial_review = captures[1]
            assert initial_review["history"] == []
            assert initial_review["config"].feature_flags.enabled("goals") is False
            assert initial_review["config"].feature_flags.enabled("multi_agent") is False
            assert initial_review["context"].model_execution.config.feature_flags.enabled("multi_agent") is False
            assert initial_review["grants"] is service.thread_runtime(service._store_id(), tid).permission_grants
            assert initial_review["context"].environment_thread_runtime.thread_environments is not None
            assert initial_review["context"].environment_thread_runtime.thread_environments.selections()[0].cwd == workspace.as_uri()
            after = repository.get_conversation(tid)
            user_exit, assistant_exit = review_exit_messages(output)
            expected_assistant = "Owned review complete" + (
                f"\n\nReview comment:\n\n- [P1] Fix owned fixture — {workspace / 'owned.txt'}:1-1\n  The fixture needs a deliberate fix."
                if findings else "")
            assert assistant_exit == expected_assistant
            assert after.context_snapshot["history"][:-2] == parent_history
            assert [(item["role"], item["content"]) for item in after.context_snapshot["history"][-2:]] == [
                ("user", user_exit), ("assistant", assistant_exit)]
            assert after.context_snapshot["app_server_policy"] == parent_policy
            assert after.model_selection == parent_selection
            assert "REVIEW_PRIVATE_TOOL_OUTPUT" not in json.dumps(after.context_snapshot)
            assert "# Review guidelines:" not in json.dumps(after.context_snapshot)
            assert not rpc.requests
            completed = [event["params"] for event in rpc.events if event["method"] == "turn/completed"]
            assert completed[-1]["turn"]["status"] == "completed"
            visible = await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc)
            assert "<user_action>" not in json.dumps(visible["thread"]["turns"])
            assert not any(event["method"] == "item/agentMessage/delta" for event in rpc.events)
            # Both existing missing-snapshot recovery consumers must retain only the
            # source exit history, not review tool output or the child prompt.
            synthesized = _synthesize_clean_snapshot_from_transcript(after.transcript, cwd=workspace)
            restored = build_restored_context_builder(replace(after, context_snapshot={}), llm=adapters[-1],
                                                     workspace_root=workspace, config=config)
            for snapshot in (synthesized, restored.export_snapshot()):
                assert "REVIEW_PRIVATE_TOOL_OUTPUT" not in json.dumps(snapshot)
                assert [(item["role"], item["content"]) for item in snapshot["history"][-2:]] == [
                    ("user", user_exit), ("assistant", assistant_exit)]
            await service.shutdown()
            service = AppServerService(repository=ConversationRepository(base_dir=tmp_path / "repository"),
                                       default_workspace=workspace, llm_factory=factory)
            await _finish(service, tid, await service.handle_turn_start({"threadId": tid, "input": "Parent followup"}, rpc))
            assert "REVIEW_PARENT_BASE" in json.dumps(requests[-1])
            assert "Owned review complete" in json.dumps(requests[-1])
            assert requests[-1]["model"] == "gpt-5.4"
        finally:
            await service.shutdown()
            runtime.close(release_lease=True)


@pytest.mark.asyncio
async def test_review_cannot_steer_and_replacement_interrupts_through_real_finalizers(tmp_path, monkeypatch):
    config, runtime = _config(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    requests, blocked = [], asyncio.Event()

    async def transport(request):
        requests.append(json.loads(request.content))
        blocked.set()
        await asyncio.Event().wait()

    repository = ConversationRepository(base_dir=tmp_path / "repository")
    rpc = RPC()
    async with httpx.AsyncClient(transport=httpx.MockTransport(transport)) as client:
        adapter = OpenAIAdapter(config.llm, http_client=client)
        service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda _: adapter)
        try:
            tid = (await service.handle_thread_start({"cwd": str(workspace), "approvalPolicy": "on-request",
                                                     "sandbox": "danger-full-access"}, rpc))["thread"]["id"]
            first = await service.handle_review_start({"threadId": tid, "target": {"type": "custom", "instructions": "First review"}}, rpc)
            await asyncio.wait_for(blocked.wait(), 10)
            for handler, params in (
                (service.handle_turn_steer, {"threadId": tid, "expectedTurnId": first["turn"]["id"], "input": "Steer attempt"}),
                (service.handle_turn_start, {"threadId": tid, "input": "Start attempt"}),
            ):
                with pytest.raises(JsonRpcError) as error:
                    await handler(params, rpc)
                assert error.value.data["codexErrorInfo"]["activeTurnNotSteerable"]["turnKind"] == "review"
            assert await service.suspend_turn_and_shutdown(tid) == {"status": "unsupportedTask"}
            prior = service._active_turn_for_thread(tid)
            with pytest.raises(JsonRpcError, match="instructions must not be empty"):
                await service.handle_review_start({"threadId": tid, "target": {"type": "custom", "instructions": " "}}, rpc)
            assert not prior.cancel_event.is_set()
            second = await service.handle_review_start({"threadId": tid, "target": {"type": "custom", "instructions": "Replacement review"}}, rpc)
            assert prior.completed_event.is_set() and prior.termination_reason == "replaced"
            assert second["turn"]["id"] != first["turn"]["id"]
            await service.handle_turn_interrupt({"threadId": tid, "turnId": second["turn"]["id"]}, rpc)
            assert service._active_turn_for_thread(tid) is None
            completed = [event["params"]["turn"] for event in rpc.events if event["method"] == "turn/completed"]
            assert {item["id"] for item in completed} == {first["turn"]["id"], second["turn"]["id"]}
            assert all(item["status"] == "interrupted" for item in completed)
            record = repository.get_conversation(tid)
            assert record.context_snapshot["app_server_policy"]["approval_policy"] == "on-request"
            assert "First review" not in json.dumps(record.context_snapshot["history"])
            user_exit, assistant_exit = review_exit_messages(None)
            for snapshot in (record.context_snapshot, _synthesize_clean_snapshot_from_transcript(record.transcript, cwd=workspace)):
                assert [(item["role"], item["content"]) for item in snapshot["history"]] == [
                    ("user", user_exit), ("assistant", assistant_exit)] * 2
            exits = [event["params"]["item"] for event in rpc.events if event["method"] == "item/completed"
                     and event["params"]["item"]["type"] == "exitedReviewMode"]
            assert [item["review"] for item in exits] == [REVIEW_FALLBACK_MESSAGE] * 2
            assert not rpc.requests
        finally:
            await service.shutdown()
            runtime.close(release_lease=True)


@pytest.mark.asyncio
async def test_review_never_policy_rejects_escalation_without_prompting_or_writing(tmp_path, monkeypatch):
    config, runtime = _config(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    requests = []

    async def transport(request):
        body = json.loads(request.content)
        requests.append(body)
        data = (_response(call={"cmd": "touch blocked.txt", "sandbox_permissions": "require_escalated",
                                "justification": "Fixture escalation must be rejected"}) if len(requests) == 1 else
                _response(text="No changes were made."))
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=data, request=request)

    rpc = RPC()
    repository = ConversationRepository(base_dir=tmp_path / "repository")
    async with httpx.AsyncClient(transport=httpx.MockTransport(transport)) as client:
        service = AppServerService(repository=repository, default_workspace=workspace,
            llm_factory=lambda selected: OpenAIAdapter(selected.llm, http_client=client))
        try:
            tid = (await service.handle_thread_start({"cwd": str(workspace), "approvalPolicy": "on-request",
                                                     "sandbox": "read-only"}, rpc))["thread"]["id"]
            result = await service.handle_review_start({"threadId": tid, "target": {"type": "custom", "instructions": "Review only"}}, rpc)
            await _finish(service, tid, result)
            assert len(requests) == 2
            assert not (workspace / "blocked.txt").exists()
            assert not rpc.requests
            tool_results = [item for item in requests[-1]["input"] if item.get("type") == "function_call_output"]
            assert tool_results and "never" in json.dumps(tool_results).lower()
            assert repository.get_conversation(tid).context_snapshot["app_server_policy"]["approval_policy"] == "on-request"
        finally:
            await service.shutdown()
            runtime.close(release_lease=True)


@pytest.mark.asyncio
async def test_base_branch_uses_real_merge_base_and_ahead_upstream(tmp_path):
    from backend.agent.review_task import resolve_review_request, review_request_from_target

    def git(*args):
        return subprocess.run(["git", *args], cwd=tmp_path, check=True, capture_output=True, text=True).stdout.strip()

    git("init", "--initial-branch=main")
    git("config", "user.name", "Owned review fixture")
    git("config", "user.email", "review@local.invalid")
    file = tmp_path / "owned.txt"
    file.write_text("base\n")
    git("add", "owned.txt")
    git("commit", "-m", "owned base")
    base = git("rev-parse", "HEAD")
    git("checkout", "-b", "feature")
    file.write_text("feature\n")
    git("commit", "-am", "owned feature")
    head = git("rev-parse", "HEAD")
    request = review_request_from_target({"type": "baseBranch", "branch": " main "})
    resolved = await resolve_review_request(request, tmp_path)
    assert f"The merge base commit for this comparison is {base}. Run `git diff {base}`" in resolved.prompt
    # The source prefers the configured upstream when it is ahead of the local branch.
    git("remote", "add", "origin", str(tmp_path / "unused-local-remote"))
    git("update-ref", "refs/remotes/origin/main", head)
    git("config", "branch.main.remote", "origin")
    git("config", "branch.main.merge", "refs/heads/main")
    ahead = await resolve_review_request(request, tmp_path)
    assert f"The merge base commit for this comparison is {head}. Run `git diff {head}`" in ahead.prompt
    missing = await resolve_review_request(review_request_from_target({"type": "baseBranch", "branch": "missing"}), tmp_path)
    assert "Start by finding the merge diff" in missing.prompt
    assert git("rev-parse", "HEAD") == head and not git("status", "--porcelain")


@pytest.mark.asyncio
@pytest.mark.parametrize("delivery", [{}, {"delivery": None}, {"delivery": "inline"}])
async def test_review_json_rpc_matches_source_markers_and_replays_final_answer(tmp_path, monkeypatch, delivery):
    """Source app-server/tests/suite/v2/review.rs, with local HTTP/SSE and a second subscriber."""
    from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
    from backend.tests.app_server.test_app_server_permissions_and_rename import _RpcHarness
    from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env

    workspace = tmp_path / "project"
    workspace.mkdir()
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    runtime = AgentRuntime(metrics_file=tmp_path / "runtime/metrics.jsonl", enable_lease_heartbeat=False)
    monkeypatch.setattr("backend.agent.runtime.default_runtime", lambda: runtime)
    path = str(workspace / "file.rs")
    hint = "commit 1234567: Tidy UI colors"
    prompt = 'Review the code changes introduced by commit 1234567deadbeef ("Tidy UI colors"). Provide prioritized, actionable findings.'
    result = {"overall_confidence_score": 0.75, "overall_correctness": "good", "overall_explanation": "Looks solid.",
              "findings": [{"title": "Prefer Stylize helpers", "body": "Use chaining.", "priority": 1, "confidence_score": 0.9,
                            "code_location": {"absolute_file_path": path, "line_range": {"start": 10, "end": 20}}}]}
    expected = f"Looks solid.\n\nReview comment:\n\n- Prefer Stylize helpers — {path}:10-20\n  Use chaining."

    async def respond(request, _reader, writer):
        assert (request.method, request.path) == ("POST", "/v1/responses")
        assert "authorization" not in request.headers
        events = [json.loads(frame.removeprefix(b"data: ")) for frame in
                  _response(text=json.dumps(result)).split(b"\n\n") if frame]
        await send_sse(writer, events)

    try:
        async with http_endpoint(respond) as endpoint:
            settings.write_text(json.dumps({
                "projects": {str(workspace): {"trust_level": "trusted"}},
                "features": {"hooks": False, "memories": False},
                "model": "gpt-5.4", "model_provider": "review_fixture",
                "model_providers": {"review_fixture": {
                    "name": "Review", "base_url": endpoint.url + "/v1", "wire_api": "responses",
                    "requires_openai_auth": False, "supports_websockets": False,
                }},
            }))
            repository = ConversationRepository(base_dir=tmp_path / "repository")
            service = AppServerService(repository=repository, default_workspace=workspace)
            rpc = _RpcHarness(service)
            peer = _RpcHarness(service)
            await rpc.start()
            await peer.start()
            try:
                thread = await rpc.call("thread/start", {"cwd": str(workspace), "modelProvider": "review_fixture",
                                                        "approvalPolicy": "on-request", "sandbox": "read-only"})
                tid = thread["thread"]["id"]
                await peer.call("thread/resume", {"threadId": tid})
                response = await rpc.call("review/start", {"threadId": tid, **delivery,
                    "target": {"type": "commit", "sha": " 1234567deadbeef ", "title": " Tidy UI colors "}})
                turn = response["turn"]
                assert response["reviewThreadId"] == tid
                assert turn["status"] == "inProgress" and turn["itemsView"] == "notLoaded"
                assert turn["items"] == [{"id": turn["id"], "type": "userMessage", "clientId": None,
                    "content": [{"type": "text", "text": hint, "text_elements": []}],
                    "startedAtMs": None, "completedAtMs": None}]
                for subscriber in (rpc, peer):
                    await asyncio.wait_for(subscriber._turn_done_events.setdefault(turn["id"], asyncio.Event()).wait(), 20)
                replay = await rpc.call("thread/read", {"threadId": tid, "includeTurns": True})
                (tmp_path / "review-wire.json").write_text(json.dumps({"response": response,
                    "primary": rpc.notifications, "peer": peer.notifications, "replay": replay}, indent=2))
                assert replay["thread"]["preview"] == prompt
                delegate, saved = replay["thread"]["turns"]
                assert saved["id"] == saved["rootTurnId"] == delegate["rootTurnId"] == turn["id"]
                assert delegate["id"] != turn["id"] and delegate["status"] == "interrupted"
                child_input, = delegate["items"]
                assert child_input["type"] == "userMessage"
                assert child_input["content"] == [{"type": "text", "text": prompt, "text_elements": []}]
                assert saved["status"] == "completed", saved.get("error")
                assert len(endpoint.requests) == 1 and not rpc.server_requests
                assert [i["type"] for i in saved["items"]] == ["enteredReviewMode", "exitedReviewMode", "agentMessage"]
                assert saved["items"][0]["review"] == hint
                assert saved["items"][1]["review"] == saved["items"][2]["text"] == expected
                assert "<user_action>" not in json.dumps(repository.get_conversation(tid).transcript)
                for subscriber in (rpc, peer):
                    started, = [m["params"]["turn"] for m in subscriber.notifications if m["method"] == "turn/started"]
                    assert started["id"] == delegate["id"] and started["rootTurnId"] == saved["id"]
                    assert started["itemsView"] == "notLoaded"
                    for item in [child_input, *saved["items"]]:
                        events = [m for m in subscriber.notifications if m["params"].get("item", {}).get("id") == item["id"]]
                        assert [m["method"] for m in events] == ["item/started", "item/completed"]
                        assert all((m["params"]["threadId"], m["params"]["turnId"]) == (tid, turn["id"]) for m in events)
                    assert not any(m["method"] == "item/agentMessage/delta" for m in subscriber.notifications)
                    assert "overall_confidence_score" not in json.dumps(subscriber.notifications)
                    terminal, = [m["params"]["turn"] for m in subscriber.notifications if m["method"] == "turn/completed"]
                    assert terminal["id"] == turn["id"] and terminal["status"] == "completed"
                    assert terminal["itemsView"] == "summary"
                    assert [item["id"] for item in terminal["items"]] == [saved["items"][-1]["id"]]
            finally:
                await peer.close()
                await rpc.close()
                await service.shutdown()
    finally:
        runtime.close(release_lease=True)


@pytest.mark.asyncio
async def test_review_rejects_invalid_targets_and_unsupported_delivery_before_execution(tmp_path, monkeypatch):
    from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST

    _, runtime = _config(monkeypatch, tmp_path)
    rpc = RPC()
    repository = ConversationRepository(base_dir=tmp_path / "repository")
    service = AppServerService(repository=repository, default_workspace=tmp_path)
    try:
        tid = (await service.handle_thread_start({"cwd": str(tmp_path)}, rpc))["thread"]["id"]
        for target, field in (({"type": "baseBranch", "branch": "   "}, "branch"),
                              ({"type": "commit", "sha": "\t"}, "sha"),
                              ({"type": "custom", "instructions": "\n\n"}, "instructions")):
            with pytest.raises(JsonRpcError, match=field + " must not be empty") as error:
                await service.handle_review_start({"threadId": tid, "target": target}, rpc)
            assert error.value.code == INVALID_REQUEST
        with pytest.raises(JsonRpcError) as error:
            await service.handle_review_start({"threadId": tid, "target": {"type": "uncommittedChanges"},
                                               "delivery": "detached"}, rpc)
        assert error.value.code == INVALID_PARAMS
        assert not service._active_turn_for_thread(tid) and not repository.get_conversation(tid).transcript
    finally:
        await service.shutdown()
        runtime.close(release_lease=True)


@pytest.mark.asyncio
async def test_review_failure_before_delegate_still_closes_turn_and_allows_retry(tmp_path, monkeypatch):
    config, runtime = _config(monkeypatch, tmp_path)
    rpc = RPC()
    repository = ConversationRepository(base_dir=tmp_path / "repository")

    async def transport(request):
        return httpx.Response(200, headers={"content-type": "text/event-stream"},
                              content=_response(text="Retry succeeded"), request=request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(transport)) as client:
        service = AppServerService(repository=repository, default_workspace=tmp_path,
            llm_factory=lambda selected: OpenAIAdapter(selected.llm, http_client=client))
        try:
            tid = (await service.handle_thread_start({"cwd": str(tmp_path)}, rpc))["thread"]["id"]
            params = {"threadId": tid, "target": {"type": "uncommittedChanges"}}

            def invalid_config(**kwargs):
                raise ValueError("Invalid review config")

            monkeypatch.setattr("backend.config.load_config", invalid_config)
            failed = await service.handle_review_start(params, rpc)
            await _finish(service, tid, failed)
            events = [event["params"]["turn"] for event in rpc.events if event["method"] == "turn/completed"]
            assert [(event["id"], event["status"]) for event in events] == [(failed["turn"]["id"], "failed")]
            assert "Invalid review config" in events[0]["error"]["message"]
            assert any(event["method"] == "item/completed" and event["params"]["item"]["type"] == "exitedReviewMode"
                       for event in rpc.events)
            monkeypatch.setattr("backend.config.load_config", lambda **_: config)
            retry = await service.handle_review_start(params, rpc)
            await _finish(service, tid, retry)
            assert retry["turn"]["id"] != failed["turn"]["id"]
            assert repository.get_conversation(tid).context_snapshot["history"][-1]["content"] == "Retry succeeded"
        finally:
            await service.shutdown()
            runtime.close(release_lease=True)
