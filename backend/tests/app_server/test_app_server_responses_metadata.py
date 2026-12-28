"""Codex 37103d7f turn_metadata.rs against real local Responses sockets."""
from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack, asynccontextmanager
import json
import subprocess
import sys
from uuid import UUID

import pytest
from websockets.asyncio.server import serve

from backend.app_server.service import AppServerService
from backend.config import SettingsError, _configured_responses_api_metadata
from backend.conversations.repository import ConversationRepository
from backend.tests.support.guardian_http_fixture import http_endpoint, send_json, send_sse
from backend.tests.app_server.test_app_server_message_phase import (
    _desktop_socket, _isolate_settings_env, _responses, _write_phase_settings,
)
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness
from backend.tests.app_server.test_app_server_provider_permission_tool_chain import _provider_final
from backend.tests.app_server.test_app_server_websocket_retry import _run_turn, _write_websocket_settings


_REVIEW_FIELDS = ("auto_review_enabled", "node_repl_auto_review_required", "node_repl_disabled")
_PLATFORM_SANDBOX = {"darwin": "seatbelt", "linux": "seccomp"}.get(sys.platform, "none")


@pytest.mark.parametrize("guardian,legacy,expected", [
    (None, True, True), ({}, True, False), ({"computer_use": "disabled"}, True, False),
    ({"computer_use": "adaptive"}, False, True), ({"computer_use": "unknown"}, False, True),
    ({"computer_use": None}, True, False), (None, "false", False),
])
def test_review_metadata_obeys_model_guardian_scope(guardian, legacy, expected):
    from backend.llm.provider_contracts import ModelDefinition
    from backend.llm.responses_metadata import responses_review_metadata

    model = ModelDefinition(provider="fixture", id="local", name="local", api="responses", base_url="",
        extra={"guardian": guardian, "node_repl_auto_review_required": legacy, "node_repl_disabled": True})
    assert responses_review_metadata(model, False) == {
        "auto_review_enabled": False, "node_repl_auto_review_required": expected, "node_repl_disabled": True}


@pytest.mark.parametrize("values,reason", [
    (dict.fromkeys([f"tag{i}" for i in range(17)], ""), "at most 16 entries"),
    ({"a" * 65: "valid"}, "short ASCII identifiers"),
    ({"space ": "valid"}, "short ASCII identifiers"),
    ({"2bad": "valid"}, "short ASCII identifiers"),
    ({"bad/field": "valid"}, "short ASCII identifiers"),
    ({"東京": "valid"}, "short ASCII identifiers"),
    ({"origin": "é" * 64 + "a"}, "at most 128 bytes"),
    ({"request_kind": "compaction"}, "reserved key"),
    ({"x-codex-turn-metadata": "{}"}, "reserved key"),
    ({"turn_trigger": "manual"}, "reserved key"),
    ({"mcp_attribution": "{}"}, "reserved key"),
    ({"origin": 17}, "strings"),
])
def test_responses_api_metadata_configuration_limits(values, reason):
    with pytest.raises(SettingsError, match=reason):
        _configured_responses_api_metadata({"responses_api_metadata": values})


def test_responses_api_metadata_accepts_boundary_sizes_and_preserves_values():
    values = {"A_1." + "-" * 60: "é" * 64, "origin": " Source ", **{f"tag{i}": "" for i in range(14)}}
    assert _configured_responses_api_metadata({"responses_api_metadata": values}) == values


@pytest.mark.asyncio
async def test_configured_metadata_does_not_reach_unscoped_or_memory_requests():
    from backend.config import LLMSettings
    from backend.llm.base import LLMMessage, StreamEventType
    from backend.llm.openai_adapter import OpenAIAdapter

    async def respond(request, reader, writer):
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]))

    async with http_endpoint(respond) as endpoint:
        adapter = OpenAIAdapter(LLMSettings(api_key="fixture", provider="custom", model="gpt-5.4",
            base_url=endpoint.url + "/v1", wire_api="responses", proxy_mode="direct",
            responses_api_metadata=(("origin", "configured-only"), ("misalignment_override", "denied"))))
        try:
            for metadata in ({}, {"_source_responses_metadata": {"request_kind": "memory", "turn_id": "memory"}}):
                events = [event async for event in adapter.stream_chat([LLMMessage("user", "Inspect.")], metadata=metadata)]
                assert events[-1].type == StreamEventType.DONE
        finally:
            await adapter.aclose()
        assert len(endpoint.requests) == 2
        for request in endpoint.requests:
            assert "metadata" not in request.body
            assert "configured-only" not in json.dumps(request.body) and "misalignment_override" not in json.dumps(request.body)
        assert json.loads(endpoint.requests[-1].headers["x-codex-turn-metadata"]) == {"request_kind": "memory", "turn_id": "memory"}


@pytest.mark.asyncio
@pytest.mark.parametrize("experimental", [False, True])
async def test_metadata_decode_precedes_capability_and_thread_lookup(tmp_path, monkeypatch, experimental):
    _isolate_settings_env(monkeypatch, tmp_path)
    service = AppServerService(repository=ConversationRepository(tmp_path / "store"), default_workspace=tmp_path)
    rpc = _RpcHarness(service)
    try:
        await rpc.rpc(1, "initialize", {"clientInfo": {"name": "fixture", "version": "1"},
            "capabilities": {"experimentalApi": experimental}})
        await rpc.rpc(2, "initialized", {})
        live = (await rpc.rpc(3, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        missing = "55555555-5555-4555-8555-555555555555"
        seq = 4
        for method in ("turn/start", "turn/steer"):
            params = {"input": [{"type": "text", "text": "No model call"}]}
            if method == "turn/steer":
                params.update(threadId=live, expectedTurnId="absent")
                inactive = "no active turn to steer"
                unknown = await rpc.rpc_raw(seq, method, {**params, "threadId": missing,
                    "responsesapiClientMetadataPatch": None})
                assert unknown["error"] == {"code": -32600, "message": f"thread not found: {missing}"}
                seq += 1
            else:
                params["threadId"] = missing
                inactive = f"thread not found: {missing}"
            for field in ("responsesapiClientMetadata", "responsesapiClientMetadataPatch"):
                gate = f"{method}.{field} requires experimentalApi capability"
                for value, message in (
                    ([], "Invalid request: invalid type: sequence, expected a map"),
                    ({"k": None}, "Invalid request: invalid type: null, expected a string"),
                    ({"k": 2}, "Invalid request: invalid type: integer `2`, expected a string"),
                    (None, inactive), ({}, inactive if experimental else gate),
                    ({"origin": "東京"}, inactive if experimental else gate),
                ):
                    reply = await rpc.rpc_raw(seq, method, {**params, field: value})
                    assert reply["error"] == {"code": -32600, "message": message}
                    seq += 1
        assert not any(event.get("method") == "turn/started" for event in rpc.transport.all_messages)
    finally:
        await rpc.close()
        await service.shutdown()


def _window(body, tid, number, headers=None):
    client = body["client_metadata"]
    meta = json.loads(client["x-codex-turn-metadata"])
    assert meta["window_id"] == client["x-codex-window-id"] == f"{tid}:{number}"
    assert meta["window_number"] == number and UUID(meta["context_window_id"]).version == 7
    assert not {"context_window_id", "window_id", "window_number"} & client.keys()
    if headers is not None:
        assert headers["x-codex-window-id"] == meta["window_id"]
        assert json.loads(headers["x-codex-turn-metadata"]) == meta
    return meta["context_window_id"]


def _turn_metadata(body, tid, source, *, prewarm=False):
    client = body["client_metadata"]
    encoded = client["x-codex-turn-metadata"]
    assert encoded.isascii() and "client:override" not in encoded
    meta = json.loads(encoded)
    assert meta["request_kind"] == ("prewarm" if prewarm else "turn")
    assert meta["model"] == body["model"]
    assert meta["thread_id"] == meta["session_id"] == tid
    assert meta["turn_id"] == client["turn_id"]
    assert (meta["turn_id"] == "") == prewarm
    if source is None:
        assert "thread_source" not in meta
    else:
        assert meta["thread_source"] == source
    assert not {"origin", "thread_source", "fiber_run_id"} & client.keys()
    return meta


@asynccontextmanager
async def _responses_socket(settings, workspace, *, handshakes=None):
    received = []

    async def respond(socket):
        if handshakes is not None:
            handshakes.append(socket.request.headers)
        async for raw in socket:
            body = json.loads(raw)
            received.append(body)
            if body.get("generate") is False:
                await socket.send(json.dumps({"type": "response.completed", "response": {
                    "id": "warmup", "status": "completed", "output": [],
                }}))
                continue
            for frame in _provider_final(f"resp_{len(received)}", "Answer."):
                await socket.send(json.dumps(frame))

    async with serve(respond, "127.0.0.1", 0) as server:
        _write_websocket_settings(settings, workspace, server.sockets[0].getsockname()[1])
        yield received


@pytest.mark.asyncio
@pytest.mark.parametrize("reviewer,policy,allowed,effective,route", [
    (None, "on-request", None, "auto_review", True),
    ("user", "on-request", None, "user", False),
    ("guardian_subagent", "untrusted", None, "auto_review", False),
    ("auto_review", "on-request", ["user"], "user", False),
    ("auto_review", {"granular": {"sandbox_approval": True, "rules": True, "mcp_elicitations": True}},
     None, "auto_review", True),
])
async def test_review_metadata_tracks_configured_reviewer_and_catalog(tmp_path, monkeypatch,
                                                                    reviewer, policy, allowed, effective, route):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    if allowed is not None:
        requirements = tmp_path / "requirements.toml"
        requirements.write_text("allowed_approvals_reviewers = " + json.dumps(allowed))
        monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(requirements))

    async def respond(request, reader, writer):
        await send_sse(writer, _responses([("answer", "final_answer", "Done.")]))

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            started = await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model="gpt-6-sol",
                                config={"approvals_reviewer": "auto_review"}, approvalsReviewer=reviewer,
                                approvalPolicy=policy)
            assert started["approvalsReviewer"] == effective
            assert (await _run_turn(rpc, receive, started["thread"]["id"]))["status"] == "completed"
        request, = endpoint.requests
        assert request.body["model"] == "gpt-6-sol"
        meta = json.loads(request.headers["x-codex-turn-metadata"])
        assert meta["auto_review_enabled"] is route
        assert meta["node_repl_auto_review_required"] is True
        assert meta["node_repl_disabled"] is False


@pytest.mark.parametrize("remote,expected", [
    ("https://alice%40example.test:fixture%3Apw@host/a%2Fb%3Fc%23d.git", "https://host/a%2Fb%3Fc%23d.git"),
    ("http://fixture-token@host:8080/repo", "http://host:8080/repo"),
    ("https://git@host/repo", "https://host/repo"),
    ("ssh://git:fixture-pw@host/repo", "ssh://git@host/repo"),
    ("ssh://alice:fixture?pw@host:22/repo", "ssh://host:22/repo"),
    ("git://alice:fixture#pw@host/repo", "git://host/repo"),
    ("file://git:fixture-pw@server/repo", "file://server/repo"),
    ("git@host:org/repo.git", "git@host:org/repo.git"),
    ("alice@[::1]:dir name/r.git", "[::1]:dir name/r.git"),
    ("git@[2001:db8::1]:repo%FF.git", "git@[2001:db8::1]:repo%FF.git"),
    ("remote-hg::alice@host:r.git", "remote-hg::host:r.git"),
    ("hg::" * 4096 + "https://alice:fixture-pw@host/r", "hg::" * 4096 + "https://host/r"),
], ids=["escaped", "token", "https-git", "ssh-git", "ssh", "git", "file", "scp", "ipv6", "ipv6-git", "helper", "nested"])
def test_workspace_remote_omits_userinfo_and_preserves_escaped_paths(remote, expected):
    from backend.agent.turn_metadata import _fetch_remote_urls

    output = f"origin\t{remote} (fetch)\norigin\tssh://fixture-push@internal/other (push)\n"
    assert _fetch_remote_urls(output.encode()) == {"origin": expected}


def test_workspace_remotes_skip_ambiguous_urls_and_malformed_output():
    from backend.agent.turn_metadata import _fetch_remote_urls

    bad = ["https://alice:fixture-pw@[invalid", "https://host:70000/path", "https://host/r?token=fixture-pw",
           "https://host/r#fixture-pw", "ssh://alice:fixture-pw@/x", "alice:fixture-pw@host:repo",
           "C:/personal/checkout", "/personal/checkout", "git:/fixture-pw", "https:/fixture-pw",
           "ext::sshpass -p fixture-pw ssh host git-upload-pack /repo", "ext::ssh://host/repo", "opaque::fixture-pw",
           "https://user:fixture-pw\\@host/path", "https://host/path\tfixture-pw", "https://user:fixture-pw@host"]
    lines = [f"bad{i}\t{remote} (fetch)" for i, remote in enumerate(bad)]
    lines.extend(["z ssh://alice@host/repo (fetch)", "a\thttps://host/r (fetch)", "a\tfile://internal/r (push)"])
    assert list(_fetch_remote_urls("\n".join(lines).encode()).items()) == [("a", "https://host/r"), ("z", "ssh://host/repo")]
    assert not _fetch_remote_urls(b"origin\thttps://host/r (fetch)\ninvalid\t\xff (fetch)\n")


@pytest.mark.asyncio
@pytest.mark.parametrize("finish", ["complete", "clean", "hold", "failure", "remotes-timeout"])
async def test_workspace_enrichment_never_holds_sampling_or_outlives_its_turn(tmp_path, monkeypatch, finish):
    from backend.workspace import executor_git

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    repo, store = tmp_path / "repo 空", tmp_path / "store"
    workspace = repo / "nested"
    workspace.mkdir(parents=True)

    def git(*args):
        return subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True, text=True).stdout.strip()

    git("init", "-q")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
        "commit", "--allow-empty", "-m", "initial")
    head = git("rev-parse", "HEAD")
    if finish == "complete":
        (repo / "untracked").write_text("work in progress")
        git("config", "url.https://alice:fixture-pass@example.invalid/org/.insteadOf", "org:")
        git("remote", "add", "origin", "org:repo.git")
        git("remote", "set-url", "--push", "origin", "https://fixture-push@example.invalid/mirror.git")
        git("remote", "add", "other", "git@example.invalid:other/repo.git")
        git("remote", "add", "invalid", "https://alice:fixture-bad@[invalid")
    issued, deliver, probing, resume = (asyncio.Event() for _ in range(4))
    real_git = executor_git.run_executor_git_metadata
    owners = []

    async def observe(service, args, **kwargs):
        if args == ("remote", "-v") and finish == "remotes-timeout":
            raise TimeoutError("optional remotes unavailable")
        if args == ("status", "--porcelain"):
            owners.append(service.context.run_context)
            probing.set()
            await resume.wait()
            if finish == "failure":
                raise TimeoutError("optional status unavailable")
        return await real_git(service, args, **kwargs)

    monkeypatch.setattr(executor_git, "run_executor_git_metadata", observe)

    async def respond(request, reader, writer):
        if request.index == 1:
            issued.set()
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]),
                       gate=deliver if request.index == 1 else None, reader=reader)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            turn = (await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Look."}],
                              responsesapiClientMetadata={"workspaces": "spoof"}))["turn"]
            try:
                await asyncio.wait_for(issued.wait(), 10)
                first = endpoint.requests[0]
                assert "workspaces" not in json.loads(first.headers["x-codex-turn-metadata"])
                await asyncio.wait_for(probing.wait(), 5)
                task = owners[0].git_enrichment_task
                if finish != "hold":
                    resume.set()
                    await asyncio.wait_for(asyncio.shield(task), 10)
                    await rpc("turn/steer", threadId=tid, expectedTurnId=turn["id"],
                              input=[{"type": "text", "text": "Continue."}], responsesapiClientMetadata={})
            finally:
                deliver.set()
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
        assert len(owners) == 1 and task.done()
        if finish == "hold":
            assert task.cancelled() and len(endpoint.requests) == 1
        else:
            first, later = endpoint.requests
            expected = {"latest_git_commit_hash": head}
            if finish == "complete":
                expected["associated_remote_urls"] = {"origin": "https://example.invalid/org/repo.git",
                                                      "other": "git@example.invalid:other/repo.git"}
                for captured in (first, later):
                    wire = json.dumps([captured.headers, captured.body])
                    assert all(value not in wire for value in ("alice:", "fixture-pass", "fixture-push", "fixture-bad"))
            if finish != "failure":
                expected["has_changes"] = finish == "complete"
            assert "workspaces" not in json.loads(first.body["client_metadata"]["x-codex-turn-metadata"])
            assert json.loads(later.headers["x-codex-turn-metadata"])["workspaces"] == {str(repo.resolve()): expected}
            assert json.loads(later.body["client_metadata"]["x-codex-turn-metadata"])["workspaces"] == {str(repo.resolve()): expected}


@pytest.mark.asyncio
async def test_workspace_enrichment_skips_prewarm_and_no_available_executor(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "repo", tmp_path / "store"
    workspace.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=workspace, check=True)
    (workspace / "pending").write_text("local-only")
    queries = []
    from backend.agent import turn_metadata

    async def observe(*args):
        queries.append(args)

    monkeypatch.setattr(turn_metadata, "enrich_turn_workspaces", observe)
    async with _responses_socket(settings, workspace) as received:
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             environments=[]))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
    assert not queries and len(received) == 2
    for body in received:
        assert "workspaces" not in json.loads(body["client_metadata"]["x-codex-turn-metadata"])


@pytest.mark.asyncio
@pytest.mark.parametrize("remote,attached", [(True, True), (True, False), (False, True)])
async def test_manual_compaction_probes_the_new_turns_executor(tmp_path, monkeypatch, remote, attached):
    from backend.agent import context_compaction_hooks
    from backend.hooks.manager import HookEvent
    from backend.mcp.app_runtime import MCPAppRuntime
    from backend.tests.app_server.test_app_server_message_phase import _compaction_response

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=workspace, check=True)
    original = context_compaction_hooks.run_context_compaction_hook
    observed = []
    apps = MCPAppRuntime()
    scopes, closed = [], []
    render = apps.model_context_messages
    close = apps.close_conversation

    def render_apps(store_id, conversation_id, **kwargs):
        scopes.append((store_id, conversation_id))
        return render(store_id, conversation_id, **kwargs)

    async def close_apps(store_id, conversation_id, **kwargs):
        closed.append((store_id, conversation_id))
        return await close(store_id, conversation_id, **kwargs)

    monkeypatch.setattr(apps, "model_context_messages", render_apps)
    monkeypatch.setattr(apps, "close_conversation", close_apps)

    async def observe(builder, event, *, trigger):
        if event == HookEvent.PRE_COMPACT and trigger == "manual":
            run = builder._tool_execution_context.run_context
            observed.append((run, run.turn_environments, run.environment_capabilities))
            # Hold the fixture at the real pre-compact hook until Git finishes.
            if run.git_enrichment_task is not None:
                await asyncio.wait_for(asyncio.shield(run.git_enrichment_task), 10)
        return await original(builder, event, trigger=trigger)

    monkeypatch.setattr(context_compaction_hooks, "run_context_compaction_hook", observe)

    async def respond(request, reader, writer):
        if request.body["input"][-1]["type"] == "compaction_trigger":
            await send_sse(writer, _compaction_response())
        else:
            await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]))

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        if remote:
            config = json.loads(settings.read_text())
            config["model_providers"]["phase_fixture"]["capabilities"] = {"remote_compaction": "v2"}
            settings.write_text(json.dumps(config))
        async with _desktop_socket(workspace, store, mcp_apps=apps) as (rpc, receive, _):
            options = {} if attached else {"environments": []}
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", **options))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
            scope = (ConversationRepository(store).store_instance_id(), tid)
            assert scopes == [scope]
            scopes.clear()
            (workspace / "new").write_text("created between turns")
            await rpc("thread/compact/start", threadId=tid)
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed", end
            run = observed[0][0]
            assert run.mcp_app_runtime is run.environment_thread_runtime.mcp_app_runtime is apps
            assert scopes == [scope]
            assert not closed
            await rpc("thread/archive", threadId=tid)
    assert closed == [scope]
    (run, snapshot, capabilities) = observed[0]
    assert snapshot is not None and snapshot._resources.close_task.done()
    assert run.initial_turn_environments is run.turn_environments is None
    assert (run.git_enrichment_task is not None) is attached
    assert run.environment_capabilities is None
    _, request = endpoint.requests
    assert "conversation_store_id" not in json.dumps([request.headers, request.body])
    assert scope[0] not in json.dumps([request.headers, request.body])
    metadata = json.loads(request.headers["x-codex-turn-metadata"])
    initial = json.loads(endpoint.requests[0].headers["x-codex-turn-metadata"])
    assert (metadata["sandbox"], metadata["sandbox_mode"]) == (initial["sandbox"], initial["sandbox_mode"])
    assert metadata["turn_id"] == end["params"]["turn"]["id"] and metadata["request_kind"] == "compaction"
    assert metadata["compaction"]["implementation"] == ("responses_compaction_v2" if remote else "responses")
    expected = {str(workspace.resolve()): {"has_changes": True}} if attached else None
    assert metadata.get("workspaces") == expected
    assert json.loads(request.body["client_metadata"]["x-codex-turn-metadata"]).get("workspaces") == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("sandbox,backend", [
    ("read-only", _PLATFORM_SANDBOX), ("workspace-write", _PLATFORM_SANDBOX),
    ("danger-full-access", "none"), ("external-sandbox", "external"),
])
async def test_sandbox_metadata_on_thread_prewarm_sampling_and_compaction(tmp_path, monkeypatch, sandbox, backend):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    async with _responses_socket(settings, workspace) as received:
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             sandbox=sandbox, approvalPolicy="on-request"))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Begin."}],
                      responsesapiClientMetadata={"sandbox": "spoof", "sandbox_mode": "spoof"})
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            await rpc("thread/compact/start", threadId=tid)
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
    for body, kind in zip(received, ("prewarm", "turn", "compaction"), strict=True):
        meta = json.loads(body["client_metadata"]["x-codex-turn-metadata"])
        assert (meta["request_kind"], meta["sandbox"], meta["sandbox_mode"]) == (kind, backend, sandbox)


@pytest.mark.asyncio
@pytest.mark.parametrize("websocket", [True, False])
async def test_configured_metadata_overrides_input_except_review_and_execution(tmp_path, monkeypatch, websocket):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    (workspace / ".minicode").mkdir()
    (workspace / ".minicode" / "config.toml").write_text('[responses_api_metadata]\norigin = "project"\n')

    async def respond(request, reader, writer):
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]))

    transport = _responses_socket(settings, workspace) if websocket else http_endpoint(respond)
    async with transport as endpoint:
        if not websocket:
            _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        legacy = ("guardian_recorded_items", "window_number", "forked_from_ordinal_exclusive", "analytics_enabled")
        config["responses_api_metadata"] = {"origin": "設定", "source": " Source ", "model": "config-model",
            "reasoning_effort": "config-effort", "misalignment_override": "denied", **dict.fromkeys(legacy, "ignored")}
        settings.write_text(json.dumps(config))
        review = '{"review_target":"RB._~:-opaque"}'
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             approvalPolicy="on-request", approvalsReviewer="auto_review"))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Begin."}],
                      responsesapiClientMetadata={"origin": "user", "misalignment_override": review, "step": "first"},
                      responsesapiClientMetadataPatch={"origin": "patch", **dict.fromkeys(_REVIEW_FIELDS, "spoof")})
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            await rpc("thread/compact/start", threadId=tid)
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            assert (await _run_turn(rpc, receive, tid, "Continue."))["status"] == "completed"
        bodies = endpoint if websocket else [r.body for r in endpoint.requests]
        kinds = (["prewarm"] if websocket else []) + ["turn", "compaction", "turn"]
        for i, (body, kind) in enumerate(zip(bodies, kinds, strict=True)):
            client = body["client_metadata"]
            meta = json.loads(client["x-codex-turn-metadata"])
            assert meta["request_kind"] == kind and "metadata" not in body
            assert [meta[key] for key in _REVIEW_FIELDS] == [True, False, False]
            assert not client.keys() & set(_REVIEW_FIELDS)
            assert "source" not in client and meta["source"] == " Source " and meta["origin"] == "設定"
            assert not any(meta.get(key) == "ignored" for key in legacy)
            assert meta.get("misalignment_override") == (review if i == int(websocket) else None)
            assert meta.get("step") == ("first" if i == int(websocket) else None)
            if kind == "compaction":
                assert (meta["model"], meta["reasoning_effort"]) == ("config-model", "config-effort")
            else:
                assert meta["model"] == body["model"] and meta.get("reasoning_effort") != "config-effort"
            if not websocket:
                assert json.loads(endpoint.requests[i].headers["x-codex-turn-metadata"]) == meta


@pytest.mark.asyncio
@pytest.mark.parametrize("source", [None, "", "界/✅"])
async def test_metadata_in_websocket_prewarm_real_turn_and_cold_resume(tmp_path, monkeypatch, source):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    handshakes = []
    async with _responses_socket(settings, workspace, handshakes=handshakes) as received:
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             threadSource=source))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            await rpc("thread/resume", threadId=tid)
            assert (await _run_turn(rpc, receive, tid, "Continue."))["status"] == "completed"
    assert len(received) == 4
    assert len(handshakes) == 2
    contexts = {_window(body, tid, 0, handshakes[i // 2] if i % 2 == 0 else None)
                for i, body in enumerate(received)}
    assert len(contexts) == 1
    for i, request in enumerate(received):
        meta = _turn_metadata(request, tid, source, prewarm=i % 2 == 0)
        assert meta["history_initialization"] == ("new" if i < 2 else "cold_resume")
        assert meta["agent_name"] == "/root"
        assert not {"forked_from_thread_id", "forked_from_ordinal_exclusive"} & meta.keys()


@pytest.mark.asyncio
@pytest.mark.parametrize("method,replacement", [
    ("turn/steer", None), ("turn/steer", {}), ("turn/steer", {"replacement": "yes"}),
    ("turn/start", {"replacement": "yes"}),
])
async def test_accepted_input_replaces_then_patches_only_client_metadata(tmp_path, monkeypatch, method, replacement):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    waiting, release = asyncio.Event(), asyncio.Event()

    async def respond(request, reader, writer):
        if request.index == 1:
            waiting.set()
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]),
                       gate=release if request.index == 1 else None, reader=reader)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            source = "feature:parity"
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             threadSource=source, approvalPolicy="on-request"))["thread"]["id"]
            reserved = dict.fromkeys(("thread_source", "thread_id", "session_id", "turn_id", "request_kind",
                "window_id", "agent_name", "x-codex-installation-id", "model", "analytics_enabled",
                "sandbox", "turn_trigger", "root_turn_id", "history_initialization", "tool_namespaces_info"),
                "client:override")
            first = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "First."}],
                responsesapiClientMetadata={**reserved, "origin": "東京", "fiber_run_id": "a"},
                responsesapiClientMetadataPatch={**reserved, "fiber_run_id": "b"})
            turn_id = first["turn"]["id"]
            try:
                await asyncio.wait_for(waiting.wait(), 10)
                applied = await rpc("turn/settings/update", threadId=tid, turnId=turn_id, approvalsReviewer="auto_review")
                assert applied["status"] == "applied"
                extra = {"expectedTurnId": turn_id} if method == "turn/steer" else {}
                if replacement is not None:
                    extra["responsesapiClientMetadata"] = replacement
                result = await rpc(method, threadId=tid, input=[{"type": "text", "text": "Second."}],
                    responsesapiClientMetadataPatch={**reserved, "fiber_run_id": "c"}, **extra)
                assert (result["turnId"] if method == "turn/steer" else result["turn"]["id"]) == turn_id
            finally:
                release.set()
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            assert (await _run_turn(rpc, receive, tid, "Next turn."))["status"] == "completed"
        initial, steered, next_turn = [_turn_metadata(r.body, tid, source) for r in endpoint.requests]
        assert [m["auto_review_enabled"] for m in (initial, steered, next_turn)] == [False, True, False]
        assert initial["origin"] == "東京" and initial["fiber_run_id"] == "b"
        assert initial["turn_id"] == steered["turn_id"] == turn_id
        assert initial["root_turn_id"] == steered["root_turn_id"] == turn_id
        assert steered["fiber_run_id"] == "c"
        assert steered.get("origin") == ("東京" if replacement is None else None)
        assert steered.get("replacement") == (replacement or {}).get("replacement")
        assert not {"origin", "fiber_run_id", "replacement"} & next_turn.keys()


def test_metadata_update_preserves_reviewed_target_and_drops_previous_fields():
    from backend.agent.provider_protocol import update_responses_client_metadata

    source = {"thread_source": "feature:parity", "request_kind": "turn"}
    target = json.dumps({"review_target": {"id": "reviewed"}})
    metadata = {"_source_responses_metadata": source}
    update_responses_client_metadata(metadata, {"origin": "desktop", "misalignment_override": target}, None)
    update_responses_client_metadata(metadata, {}, {"misalignment_override": "changed", "thread_source": "other"})
    assert metadata["responsesapi_client_metadata"] == {"misalignment_override": target}
    assert metadata["_source_responses_metadata"] == {**source, "misalignment_override": target}
    ordinary = {"_source_responses_metadata": source}
    update_responses_client_metadata(ordinary, {"misalignment_override": "legacy"}, None)
    update_responses_client_metadata(ordinary, {}, None)
    assert ordinary["_source_responses_metadata"] == source
    assert ordinary["responsesapi_client_metadata"] == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("websocket", [True, False])
async def test_ephemeral_fork_shares_cache_but_keeps_its_session_identity(tmp_path, monkeypatch, websocket):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, reader, writer):
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]))

    transport = _responses_socket(settings, workspace) if websocket else http_endpoint(respond)
    async with transport as endpoint:
        if not websocket:
            _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            parent = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, parent))["status"] == "completed"
            child = (await rpc("thread/fork", threadId=parent, excludeTurns=True, ephemeral=True,
                               threadSource="temporary"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, child, "Child."))["status"] == "completed"
            assert (await _run_turn(rpc, receive, parent, "Parent."))["status"] == "completed"
        bodies = endpoint if websocket else [r.body for r in endpoint.requests]
        expected = [parent, parent, child, child, parent] if websocket else [parent, child, parent]
        assert child != parent
        assert len({_window(body, tid, 0) for body, tid in zip(bodies, expected, strict=True)}) == 1
        for i, (body, tid) in enumerate(zip(bodies, expected, strict=True)):
            assert body["prompt_cache_key"] == parent
            client = body["client_metadata"]
            assert client["session_id"] == client["thread_id"] == tid
            meta = _turn_metadata(body, tid, "temporary" if tid == child else None, prewarm=websocket and i in (0, 2))
            if tid == child:
                assert meta["history_initialization"] == "warm_fork"
                assert meta["forked_from_thread_id"] == parent
                assert meta["forked_from_ordinal_exclusive"] == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["warm", "cold", "shallow", "legacy", "cut", "empty", "nested", "attached"])
async def test_fork_initialization_and_cutoff_survive_reconnect_and_reload(tmp_path, monkeypatch, mode):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    async with _responses_socket(settings, workspace) as received, AsyncExitStack() as stack:
        rpc, receive, _ = await stack.enter_async_context(_desktop_socket(workspace, store))
        parent = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                            historyMode="legacy" if mode == "legacy" else "paginated"))["thread"]["id"]
        first = await _run_turn(rpc, receive, parent)
        assert first["status"] == "completed"
        await rpc("thread/resume", threadId=parent)
        assert (await _run_turn(rpc, receive, parent, "Second."))["status"] == "completed"
        if mode == "cold":
            await stack.aclose()
            rpc, receive, _ = await stack.enter_async_context(_desktop_socket(workspace, store))
            assert parent not in (await rpc("thread/loaded/list"))["data"]
        options = {"cut": {"lastTurnId": first["id"]}, "empty": {"beforeTurnId": first["id"]}}.get(mode, {})
        child = (await rpc("thread/fork", threadId=parent, excludeTurns=True, threadSource="fork",
                           shallow=mode in ("shallow", "nested"), attachToSource=mode == "attached", **options))["thread"]["id"]
        assert (await _run_turn(rpc, receive, child, "Child."))["status"] == "completed"
        expected = [(parent, None, None, "new")] * 3
        origin = "cold_fork" if mode == "cold" else "warm_fork"
        cutoff = {"legacy": None, "empty": None, "cut": 2}.get(mode, 4)
        expected.extend([(child, parent, cutoff, origin)] * 2)
        if mode == "nested":
            parent = child
            child = (await rpc("thread/fork", threadId=parent, excludeTurns=True, threadSource="fork",
                               shallow=True))["thread"]["id"]
            assert (await _run_turn(rpc, receive, child, "Grandchild."))["status"] == "completed"
            cutoff = 6
            expected.extend([(child, parent, cutoff, "warm_fork")] * 2)
        await stack.aclose()
        rpc, receive, _ = await stack.enter_async_context(_desktop_socket(workspace, store))
        await rpc("thread/resume", threadId=child)
        assert (await _run_turn(rpc, receive, child, "Reloaded."))["status"] == "completed"
        expected.extend([(child, parent, cutoff, "cold_resume")] * 2)
    for request, (tid, forked, ordinal, origin) in zip(received, expected, strict=True):
        meta = _turn_metadata(request, tid, "fork" if forked else None, prewarm=request.get("generate") is False)
        assert request["prompt_cache_key"] == tid
        assert meta["history_initialization"] == origin
        assert meta.get("forked_from_thread_id") == forked
        assert meta.get("forked_from_ordinal_exclusive") == ordinal
        assert ("forked_from_ordinal_exclusive" in meta) == (ordinal is not None)


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["completed", "failed", "interrupted"])
async def test_native_compaction_window_changes_only_after_commit(tmp_path, monkeypatch, status):
    from backend.tests.app_server.test_app_server_message_phase import _compaction_response
    from backend.tests.app_server.test_app_server_dynamic_result_formats import SPEC

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    started, disconnected = asyncio.Event(), asyncio.Event()

    async def respond(request, reader, writer):
        if request.index != 2:
            await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]))
            return
        assert request.body["input"][-1] == {"type": "compaction_trigger"}
        started.set()
        if status == "interrupted":
            assert await reader.read() == b""
            disconnected.set()
        elif status == "failed":
            await send_json(writer, {"error": {"message": "invalid compaction", "type": "invalid_request_error"}}, 400)
        else:
            await send_sse(writer, _compaction_response())

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config["model_providers"]["phase_fixture"]["capabilities"] = {"remote_compaction": "v2"}
        settings.write_text(json.dumps(config))
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             dynamicTools=[SPEC]))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
            mark = len(events)
            await rpc("thread/compact/start", threadId=tid)
            await asyncio.wait_for(started.wait(), 10)
            if status == "interrupted":
                while not (begin := [e for e in events[mark:] if e.get("method") == "turn/started"]):
                    await receive()
                await rpc("turn/interrupt", threadId=tid, turnId=begin[0]["params"]["turn"]["id"])
                await asyncio.wait_for(disconnected.wait(), 5)
            while not (ends := [e for e in events[mark:] if e.get("method") == "turn/completed"]):
                await receive()
            assert ends[0]["params"]["turn"]["status"] == status
            last = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"][-1]
            assert last["status"] == status
            assert [item["type"] for item in last["items"]] == (["contextCompaction"] if status == "completed" else [])
            assert (await _run_turn(rpc, receive, tid, "After compact."))["status"] == "completed"
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            await rpc("thread/resume", threadId=tid)
            assert (await _run_turn(rpc, receive, tid, "After reconnect."))["status"] == "completed"
    first, compact, after, restored = endpoint.requests
    assert any(tool.get("name") == SPEC["name"] for tool in first.body["tools"])
    assert first.body["tools"] == compact.body["tools"] == after.body["tools"] == restored.body["tools"]
    assert compact.body["input"][:-2] == first.body["input"]
    assert compact.body["input"][-2]["role"] == "assistant"
    old = _window(first.body, tid, 0, first.headers)
    assert _window(compact.body, tid, 0, compact.headers) == old
    number = int(status == "completed")
    new = _window(after.body, tid, number, after.headers)
    assert _window(restored.body, tid, number, restored.headers) == new
    assert (new != old) == (status == "completed")
    assert ("fixture-window" in json.dumps(after.body["input"])) == (status == "completed")


@pytest.mark.asyncio
@pytest.mark.parametrize("status,changed", [
    ("completed", False), ("failed", False), ("interrupted", False), ("completed", True),
])
async def test_native_compaction_uses_the_foreground_websocket(tmp_path, monkeypatch, status, changed):
    from backend.tests.app_server.test_app_server_dynamic_result_formats import SPEC
    from backend.tests.app_server.test_app_server_message_phase import _compaction_response

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    started = asyncio.Event()
    requests, connections = [], []

    async def respond(socket):
        connections.append(socket)
        async for raw in socket:
            body = json.loads(raw)
            if body.get("generate") is False:
                await socket.send(json.dumps({"type": "response.completed", "response": {
                    "id": "warmup", "status": "completed", "output": [],
                }}))
                continue
            requests.append(body)
            await socket.send(json.dumps({"type": "response.metadata", "headers": {
                "x-codex-turn-state": f"route-{len(requests)}"}}))
            if len(requests) == 2:
                started.set()
                if status == "interrupted":
                    await socket.wait_closed()
                    return
                frames = _compaction_response()
                if status == "failed":
                    frames.insert(2, frames[1])
            else:
                frames = _provider_final(f"resp_{len(requests)}", "Done.")
            for frame in frames:
                await socket.send(json.dumps(frame))

    async with serve(respond, "127.0.0.1", 0) as server:
        _write_websocket_settings(settings, workspace, server.sockets[0].getsockname()[1])
        config = json.loads(settings.read_text())
        config["model_providers"]["phase_fixture"]["capabilities"] = {"remote_compaction": "v2"}
        settings.write_text(json.dumps(config))
        service = AppServerService(repository=ConversationRepository(store), default_workspace=workspace)
        async with _desktop_socket(workspace, store, service=service) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
            if changed:
                # Session::replace_dynamic_tools is a host operation. A rejected
                # change must leave the already accepted catalog in force.
                await service.replace_dynamic_tools(tid, [SPEC], allow_persistent_updates=True)
                with pytest.raises(PermissionError):
                    await service.replace_dynamic_tools(tid, [], allow_persistent_updates=False)
            mark = len(events)
            await rpc("thread/compact/start", threadId=tid)
            if status == "interrupted":
                await asyncio.wait_for(started.wait(), 5)
                while not (begin := [e for e in events[mark:] if e.get("method") == "turn/started"]):
                    await receive()
                await rpc("turn/interrupt", threadId=tid, turnId=begin[0]["params"]["turn"]["id"])
            while not (ends := [e for e in events[mark:] if e.get("method") == "turn/completed"]):
                await receive()
            assert ends[0]["params"]["turn"]["status"] == status
            assert len(requests) == 2 and len(connections) == 1
            if status != "completed":
                await asyncio.wait_for(connections[0].wait_closed(), 3)
            assert (await _run_turn(rpc, receive, tid, "After compact."))["status"] == "completed"
            assert len(connections) == (1 if status == "completed" else 2)
    first, compact, after = requests
    assert compact["type"] == "response.create" and compact["input"][-1] == {"type": "compaction_trigger"}
    assert compact["tools"] == after["tools"]
    if changed:
        assert not any(tool.get("name") == SPEC["name"] for tool in first["tools"])
        assert any(tool.get("name") == SPEC["name"] for tool in compact["tools"])
        assert "previous_response_id" not in compact and "Begin sampling." in str(compact["input"])
    else:
        assert compact["tools"] == first["tools"]
        assert compact["input"] == [{"type": "compaction_trigger"}]
        assert compact["previous_response_id"] == "resp_1"
    assert all(body["parallel_tool_calls"] is True for body in (first, compact, after))
    assert "extra_headers" not in compact and "previous_response_id" not in after
    assert all("x-codex-turn-state" not in body["client_metadata"] for body in requests)
    old = _window(first, tid, 0)
    assert _window(compact, tid, 0) == old
    assert (_window(after, tid, int(status == "completed")) != old) == (status == "completed")
    assert ("fixture-window" in json.dumps(after["input"])) == (status == "completed")


@pytest.mark.asyncio
@pytest.mark.parametrize("websocket", [True, False])
@pytest.mark.parametrize("forked", [False, True])
async def test_manual_compaction_owns_a_separate_turn_in_the_same_thread(tmp_path, monkeypatch, websocket, forked):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, reader, writer):
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]))

    handshakes = []
    transport = _responses_socket(settings, workspace, handshakes=handshakes) if websocket else http_endpoint(respond)
    async with transport as endpoint:
        if not websocket:
            _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            parent = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                                threadSource="feature:parity"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, parent))["status"] == "completed"
            tid = parent
            if forked:
                tid = (await rpc("thread/fork", threadId=parent, excludeTurns=True, ephemeral=True,
                                 threadSource="temporary"))["thread"]["id"]
            before = await _run_turn(rpc, receive, tid, "Before compacting.")
            assert before["status"] == "completed"
            assert await rpc("thread/compact/start", threadId=tid) == {}
            while (end := await receive()).get("method") != "turn/completed":
                pass
            compact = end["params"]["turn"]
            assert compact["status"] == "completed", compact
            after = await _run_turn(rpc, receive, tid, "After compacting.")
            assert after["status"] == "completed"
        bodies = endpoint if websocket else [r.body for r in endpoint.requests]
        previous, request, following = bodies[-3:]
        assert request["parallel_tool_calls"] is False
        assert previous["parallel_tool_calls"] is following["parallel_tool_calls"] is True
        if websocket:
            assert len(handshakes) == 1 + int(forked)
            assert "previous_response_id" not in request and "previous_response_id" not in following
        old = _window(previous, tid, 0)
        assert _window(request, tid, 0) == old
        assert _window(following, tid, 1) != old
        source = "temporary" if forked else "feature:parity"
        assert _turn_metadata(previous, tid, source)["turn_id"] == before["id"]
        assert _turn_metadata(following, tid, source)["turn_id"] == after["id"]
        assert len({before["id"], compact["id"], after["id"]}) == 3
        assert request["prompt_cache_key"] == parent
        client = request["client_metadata"]
        meta = json.loads(client["x-codex-turn-metadata"])
        assert meta["session_id"] == meta["thread_id"] == client["session_id"] == client["thread_id"] == tid
        assert meta["turn_id"] == meta["root_turn_id"] == client["turn_id"] == client["root_turn_id"] == compact["id"]
        assert meta["agent_name"] == "/root" and meta["thread_source"] == source
        assert meta["turn_started_at_unix_ms"] // 1000 == compact["startedAt"]
        assert meta["history_initialization"] == ("warm_fork" if forked else "new")
        assert meta.get("forked_from_thread_id") == (parent if forked else None)
        assert meta.get("forked_from_ordinal_exclusive") == (2 if forked else None)
        assert meta["request_kind"] == "compaction"
        assert meta["compaction"] == {"trigger": "manual", "reason": "user_requested", "implementation": "responses",
                                      "phase": "standalone_turn", "strategy": "memento"}
        assert not {"model", "reasoning_effort", "tool_namespaces_info"} & meta.keys()


@pytest.mark.asyncio
@pytest.mark.parametrize("override,targeted", [
    ('{"review_target":"RB._~:-opaque"}', True), ('{"review_target":null}', True),
    ('{"timestamp":1750000000}', False), ("legacy", False),
])
async def test_pre_turn_compaction_reserves_review_target_for_the_user_request(tmp_path, monkeypatch, override, targeted):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, reader, writer):
        frames = _responses([(f"answer-{request.index}", "final_answer", "Done.")])
        # A settled answer crosses the pre-turn threshold. The next input
        # owns both the compaction dispatch and the following sampling step.
        used = 84_215 if request.index == 1 else 128
        frames[-1]["response"]["usage"] = {"input_tokens": used, "output_tokens": 8, "total_tokens": used + 8}
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config.update(model_context_window=100_000, model_auto_compact_token_limit=80_000)
        settings.write_text(json.dumps(config))
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             threadSource="feature:parity", approvalPolicy="never", approvalsReviewer="auto_review"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
            turn = (await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Proceed."}],
                              additionalContext={"src": {"kind": "untrusted", "value": "Pending private content"}},
                              responsesapiClientMetadata={"origin": "fixture", "misalignment_override": override}))["turn"]
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
        _, compact, sampling = endpoint.requests
        assert compact.body["parallel_tool_calls"] is False
        assert sampling.body["parallel_tool_calls"] is True
        old = _window(endpoint.requests[0].body, tid, 0)
        assert _window(compact.body, tid, 0, compact.headers) == old
        assert _window(sampling.body, tid, 1, sampling.headers) != old
        canonical = json.loads(compact.body["client_metadata"]["x-codex-turn-metadata"])
        final = _turn_metadata(sampling.body, tid, "feature:parity")
        assert canonical["request_kind"] == "compaction" and canonical["compaction"]["phase"] == "pre_turn"
        for pending in ("Proceed.", "Pending private content"):
            assert pending not in str(compact.body["input"])
            assert str(sampling.body["input"]).count(pending) == 1
        for data in (canonical, final):
            assert all(data[key] is False for key in _REVIEW_FIELDS)
            assert (data["sandbox"], data["sandbox_mode"]) == (_PLATFORM_SANDBOX, "workspace-write")
        assert canonical["origin"] == final["origin"] == "fixture"
        assert final["misalignment_override"] == override and "compaction" not in final
        assert json.loads(compact.headers["x-codex-turn-metadata"]) == canonical
        if targeted:
            assert "misalignment_override" not in canonical
            assert "review_target" not in json.dumps(compact.body)
        else:
            assert canonical["misalignment_override"] == override
        assert canonical["turn_id"] == canonical["root_turn_id"] == final["turn_id"] == turn["id"]
        for key in ("session_id", "thread_id", "agent_name", "thread_source", "turn_started_at_unix_ms", "history_initialization"):
            assert canonical[key] == final[key]
        assert canonical["turn_started_at_unix_ms"] // 1000 == end["params"]["turn"]["startedAt"]
        assert not {"model", "reasoning_effort", "tool_namespaces_info"} & canonical.keys()
