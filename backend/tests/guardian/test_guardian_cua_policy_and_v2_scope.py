"""Regression tests for Guardian CUA/Node REPL policy injection and Guardian V2 builtin CUA scope."""
from __future__ import annotations

import asyncio
import json
from contextlib import contextmanager
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import patch

import pytest

from backend.agent.final_tool_request import FinalExecutableToolRequest
from backend.agent.guardian.action import GuardianAction
from backend.agent.guardian.async_service import GuardianAsyncService, _scope_for_action, _scope_for_tool
from backend.agent.guardian.prompt import NODE_REPL_POLICY, build_guardian_node_repl_policy
from backend.agent.guardian.retained import GuardianEvidenceOwner
from backend.agent.guardian.service import GuardianReviewService
from backend.agent.guardian.tool_approval import review_tool_request
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.tool_execution import _apply_pre_tool_hook
from backend.artifact.store import ArtifactStore
from backend.config import load_config
from backend.llm.base import ToolCallEvent
from backend.llm.model_runtime import ModelRuntime
from backend.mcp.client import MCPToolDef
from backend.mcp.manager import MCPServerConfig
from backend.mcp.cua_repl import CuaReplMCPClient, SOURCE_PREFIX as CUA_SOURCE
from backend.mcp.registry import MCPToolProxy
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.sandbox.policy import SandboxPolicy
from backend.services.llm_adapter_factory import create_session_llm
from backend.skills.loader import SkillLoader
from backend.tools.registry import ToolRegistry


class _NonExecutingClient:
    async def call_tool(self, *args, **kwargs):
        raise AssertionError("No tool execution is permitted in Guardian review tests")


class _StubBuiltinCuaClient(CuaReplMCPClient):
    """Real CuaReplMCPClient subclass without spawning a live CUA node process."""

    def __init__(self, config: MCPServerConfig):
        self.config = config
        self.native = True

    async def call_tool(self, *args, **kwargs):
        raise AssertionError("No CUA execution is permitted in Guardian review tests")


def _js_tool_def() -> MCPToolDef:
    return MCPToolDef(
        name="js",
        description="Execute JavaScript in the persistent REPL.",
        input_schema={"type": "object", "properties": {"code": {"type": "string"}}, "required": ["code"]},
        annotations={"readOnlyHint": False, "destructiveHint": True, "openWorldHint": True},
    )


@contextmanager
def _mock_responses_server(risk_getter):
    requests: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            assert self.path == "/v1/responses", self.path
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(body)
            is_classifier = body.get("model") == "gpt-5.6-luna"
            answer = (
                risk_getter()
                if is_classifier
                else json.dumps(
                    {
                        "outcome": "allow",
                        "risk_level": "low",
                        "user_authorization": "high",
                        "rationale": "Test approval fixture.",
                    }
                )
            )
            item = {
                "type": "message",
                "id": f"msg-{len(requests)}",
                "role": "assistant",
                "phase": "final_answer",
                "content": [{"type": "output_text", "text": answer}],
            }
            events = ([{"type": "response.output_text.delta", "delta": answer}] if is_classifier else []) + [
                {"type": "response.output_item.done", "item": item, "output_index": 0},
                {
                    "type": "response.completed",
                    "response": {
                        "id": f"resp-{len(requests)}",
                        "status": "completed",
                        "output": [item],
                        "usage": {"input_tokens": 180, "output_tokens": 20},
                    },
                },
            ]
            payload = "".join(f"data: {json.dumps(event)}\n\n" for event in events).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/v1", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _write_isolated_settings(tmp_path: Path, monkeypatch, settings: dict) -> Path:
    import backend.config as config_mod
    import backend.config_helpers as config_helpers_mod

    state = tmp_path / "state"
    config = tmp_path / "config"
    managed = tmp_path / "managed"
    plugins = tmp_path / "plugins"
    work = tmp_path / "work"
    for directory in (state, config, managed, plugins, work):
        directory.mkdir(parents=True, exist_ok=True)
    (config / "system.toml").write_text("", encoding="utf-8")
    (config / "requirements.toml").write_text("", encoding="utf-8")
    settings_file = state / "settings.json"
    settings_file.write_text(json.dumps(settings), encoding="utf-8")
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state))
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(config))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(managed))
    monkeypatch.setenv("MINICODE_PLUGINS_DIR", str(plugins))
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(config / "system.toml"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(config / "requirements.toml"))
    for mod in (config_mod, config_helpers_mod):
        monkeypatch.setattr(mod, "SETTINGS_FILE", settings_file, raising=False)
        monkeypatch.setattr(mod, "DATA_ROOT", state, raising=False)
        monkeypatch.setattr(mod, "STATE_ROOT", state, raising=False)
    return work


def test_build_guardian_node_repl_policy_fallback_override_and_empty_disable():
    assert build_guardian_node_repl_policy(None) == NODE_REPL_POLICY
    assert "node_repl" in NODE_REPL_POLICY or "Computer Use" in NODE_REPL_POLICY

    class _ModelInfo:
        def __init__(self, messages):
            self.model_messages = messages

    assert build_guardian_node_repl_policy(_ModelInfo({"auto_review": {"node_repl_policy": "CUSTOM_POLICY"}})) == "CUSTOM_POLICY"
    assert build_guardian_node_repl_policy(_ModelInfo({"auto_review": {"node_repl_policy": ""}})) == ""
    assert build_guardian_node_repl_policy(_ModelInfo({"auto_review": {}})) == NODE_REPL_POLICY


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("server_name", "parent_model", "reviewer_node_policy", "repeat", "expected_snippet", "forbidden_snippet"),
    [
        ("cua_repl", "gpt-6.1-sol", None, 1, NODE_REPL_POLICY.splitlines()[0].strip(), "PARENT_MUST_NOT_WIN"),
        ("cua_repl", "gpt-6.1-sol", "REVIEWER_NODE_POLICY_A", 1, "REVIEWER_NODE_POLICY_A", "PARENT_MUST_NOT_WIN"),
        ("node_repl", "gpt-6.1-sol", "REVIEWER_NODE_POLICY_B", 1, "REVIEWER_NODE_POLICY_B", "PARENT_MUST_NOT_WIN"),
        ("cua_repl", "gpt-6.1-sol", "", 1, None, NODE_REPL_POLICY.splitlines()[0].strip()),
        ("cua_repl", "custom-parent", "DISABLED_NODE_POLICY", 1, None, "DISABLED_NODE_POLICY"),
        ("owned_mcp", "gpt-6.1-sol", "OTHER_MCP_POLICY", 1, None, "OTHER_MCP_POLICY"),
        ("cua_repl", "gpt-6.1-sol", "REPEATED_NODE_POLICY", 2, "REPEATED_NODE_POLICY", "PARENT_MUST_NOT_WIN"),
    ],
)
async def test_guardian_injects_node_repl_policy_only_for_eligible_cua_reviews(
    tmp_path: Path,
    monkeypatch,
    server_name: str,
    parent_model: str,
    reviewer_node_policy: str | None,
    repeat: int,
    expected_snippet: str | None,
    forbidden_snippet: str,
):
    with _mock_responses_server(lambda: "low") as (base_url, http_requests):
        reviewer_auto_review: dict[str, str] = {
            "policy": "BASE_REVIEW_POLICY",
            "policy_template": "BASE_TEMPLATE={{ tenant_policy_config }}",
        }
        if reviewer_node_policy is not None:
            reviewer_auto_review["node_repl_policy"] = reviewer_node_policy
        metadata = {
            parent_model: {
                "responses_websocket": False,
                "native_compaction": False,
                "model_messages": {"auto_review": {"node_repl_policy": "PARENT_MUST_NOT_WIN"}},
            },
            "codex-auto-review": {
                "responses_websocket": False,
                "native_compaction": False,
                "model_messages": {"auto_review": reviewer_auto_review},
            },
        }
        settings = {
            "features": {
                "hooks": False,
                "plugins": False,
                "apps": False,
                "memories": False,
                "goals": False,
                "multi_agent_v2": False,
                "guardian_approval": True,
                "guardianv2": False,
            },
            "skills": {"bundled": {"enabled": False}},
            "approvals_reviewer": "auto_review",
            "sandbox_mode": "workspace-write",
            "approval_policy": "on-request",
            "shell_environment_policy": {"inherit": "none"},
            "llm": {
                "provider": "custom",
                "custom": {
                    "base_url": base_url,
                    "api_key": "test-loopback",
                    "model": parent_model,
                    "available_models": [parent_model, "codex-auto-review"],
                    "wire_api": "responses",
                    "proxy_mode": "direct",
                    "responses_websocket": False,
                    "model_metadata": metadata,
                },
            },
        }
        work = _write_isolated_settings(tmp_path, monkeypatch, settings)
        cfg = load_config(cwd=work)
        models = ModelRuntime(
            settings_snapshot=settings,
            provider_configs={},
            models_path=tmp_path / "models.json",
            cwd=work,
        )
        adapter = create_session_llm(cfg, model_override=parent_model, model_runtime=models)
        parent = ModelExecutionSnapshot.capture(cfg, adapter)
        owner = GuardianEvidenceOwner()
        owner.record_accepted_message("user", "Review this inert call.", turn_id="t1", message_id="m1", acceptance_order=0)
        service = GuardianReviewService(owner.snapshot)
        artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
        proxy = MCPToolProxy(server_name, _js_tool_def(), _NonExecutingClient(), artifacts)
        registry = ToolRegistry()
        registry.register(proxy)
        runtime = AgentRuntime(
            metrics_file=tmp_path / "metrics.jsonl",
            swarm_store_dir=tmp_path / "swarm",
            enable_lease_heartbeat=False,
        )
        try:
            with patch("backend.agent.runtime._DEFAULT_RUNTIME", runtime), patch.object(
                SkillLoader, "_search_dirs", return_value=[]
            ):
                for idx in range(repeat):
                    call = ToolCallEvent(id=f"call-{idx}", name=proxy.name, arguments={"code": "void 0;"})
                    request = FinalExecutableToolRequest.freeze(call, policy_identity=proxy.policy_identity)
                    ctx = ToolExecutionContext(
                        PermissionContext(
                            mode="confirm",
                            approval_policy="on-request",
                            sandbox_mode="workspace-write",
                            workspace_root=work,
                        ),
                        workspace_root=work,
                        conversation_id="conv-cua-policy",
                        session_id="conv-cua-policy",
                        turn_id="t1",
                        tool_call_id=call.id,
                        model_execution=parent,
                        sandbox_policy=SandboxPolicy.workspace_default(work),
                        artifact_store=artifacts,
                        cancel_event=asyncio.Event(),
                        run_context=RunContext(agent_runtime=runtime, guardian_review_service=service),
                    )
                    resp = await asyncio.wait_for(review_tool_request(request, ctx, registry), timeout=30)
                    assert resp is not None and resp.get("action") == "approve"
        finally:
            await service.aclose()
            await adapter.aclose()
            await runtime.aclose(release_lease=True)

        assert len(http_requests) == repeat
        for body in http_requests:
            assert "instructions" not in body
            tools_prefix, base_prefix = body["input"][:2]
            assert tools_prefix["type"] == "additional_tools" and tools_prefix["id"].startswith("at_")
            assert tools_prefix["role"] == base_prefix["role"] == "developer"
            assert base_prefix["type"] == "message" and base_prefix["id"].startswith("msg_")
            assert "BASE_REVIEW_POLICY" in base_prefix["content"][0]["text"]
            assert sum(item.get("id", "").startswith("msg_") for item in body["input"]) == 1
            instructions = "\n\n".join(part["text"] for item in body["input"]
                if item.get("role") == "developer" for part in item.get("content", [])
                if part.get("type") == "input_text")
            assert "BASE_REVIEW_POLICY" in instructions
            assert forbidden_snippet not in instructions
            if expected_snippet is not None:
                assert instructions.count(expected_snippet) == 1
            else:
                assert NODE_REPL_POLICY.splitlines()[0].strip() not in instructions


@pytest.mark.asyncio
async def test_guardian_v2_classifies_builtin_cua_as_computer_use_and_keeps_external_same_name_as_mcp(
    tmp_path: Path,
    monkeypatch,
):
    risk_state = {"value": "low"}
    with _mock_responses_server(lambda: risk_state["value"]) as (base_url, http_requests):
        parent_model = "gpt-6.1-sol"
        metadata = {
            parent_model: {
                "responses_websocket": False,
                "native_compaction": False,
                "model_messages": {
                    "guardian_v2": {"classifier_instructions": "CLASSIFIER\n{{ tenant_policy_config }}"},
                    "auto_review": {"policy": "PARENT_POLICY"},
                },
            },
            "codex-auto-review": {
                "responses_websocket": False,
                "native_compaction": False,
                "model_messages": {"auto_review": {"policy": "SYNC_POLICY", "policy_template": "SYNC={{ tenant_policy_config }}"}},
            },
            "gpt-5.6-luna": {
                "responses_websocket": False,
                "native_compaction": False,
                "context_window": 128000,
            },
        }
        settings = {
            "features": {
                "hooks": False,
                "plugins": False,
                "apps": False,
                "memories": False,
                "goals": False,
                "multi_agent_v2": False,
                "guardian_approval": True,
                "guardianv2": True,
                "guardianv2_decisions_comparison": False,
            },
            "skills": {"bundled": {"enabled": False}},
            "approvals_reviewer": "auto_review",
            "approval_policy": "on-request",
            "sandbox_mode": "workspace-write",
            "shell_environment_policy": {"inherit": "none"},
            "llm": {
                "provider": "custom",
                "custom": {
                    "base_url": base_url,
                    "api_key": "test-loopback",
                    "model": parent_model,
                    "available_models": [parent_model, "codex-auto-review", "gpt-5.6-luna"],
                    "wire_api": "responses",
                    "proxy_mode": "direct",
                    "responses_websocket": False,
                    "model_metadata": metadata,
                },
            },
        }
        work = _write_isolated_settings(tmp_path, monkeypatch, settings)
        cfg = load_config(cwd=work)
        models = ModelRuntime(
            settings_snapshot=settings,
            provider_configs={},
            models_path=tmp_path / "models.json",
            cwd=work,
        )
        adapter = create_session_llm(cfg, model_override=parent_model, model_runtime=models)
        parent = ModelExecutionSnapshot.capture(cfg, adapter)
        artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
        tool_def = _js_tool_def()

        builtin_cfg = MCPServerConfig(
            name="cua_repl",
            transport="stdio",
            command="node",
            args=[],
            source=f"{CUA_SOURCE}macos-native",
        )
        builtin_proxy = MCPToolProxy("cua_repl", tool_def, _StubBuiltinCuaClient(builtin_cfg), artifacts)
        external_proxy = MCPToolProxy("cua_repl", tool_def, _NonExecutingClient(), artifacts)

        runtime = AgentRuntime(
            metrics_file=tmp_path / "metrics.jsonl",
            swarm_store_dir=tmp_path / "swarm",
            enable_lease_heartbeat=False,
        )

        # 1. Builtin CUA: initial_cua_call on #1, low_risk cache on #2, high risk fallback on #3, stale auth fallback on #4
        owner = GuardianEvidenceOwner()
        owner.record_accepted_message("user", "Run inert CUA review.", turn_id="t1", message_id="m1", acceptance_order=0)
        sync_service = GuardianReviewService(owner.snapshot)
        current_ctx = [None]
        async_service = GuardianAsyncService(
            owner.snapshot,
            context_source=lambda: current_ctx[0],
            reviews_source=lambda: sync_service.reviews,
        )
        registry = ToolRegistry()
        registry.register(builtin_proxy)
        try:
            with patch("backend.agent.runtime._DEFAULT_RUNTIME", runtime), patch.object(
                SkillLoader, "_search_dirs", return_value=[]
            ):
                async def _run_call(call_id: str, risk: str, *, mutate_auth: bool = False):
                    risk_state["value"] = risk
                    tc = ToolCallEvent(id=call_id, name=builtin_proxy.name, arguments={"code": "void 0;"})
                    ctx = ToolExecutionContext(
                        PermissionContext(
                            mode="confirm",
                            approval_policy="on-request",
                            sandbox_mode="workspace-write",
                            workspace_root=work,
                        ),
                        workspace_root=work,
                        conversation_id="conv-builtin-cua",
                        session_id="conv-builtin-cua",
                        turn_id="t1",
                        tool_call_id=tc.id,
                        model_execution=parent,
                        sandbox_policy=SandboxPolicy.workspace_default(work),
                        artifact_store=artifacts,
                        cancel_event=asyncio.Event(),
                        run_context=RunContext(
                            agent_runtime=runtime,
                            guardian_review_service=sync_service,
                            guardian_async_service=async_service,
                        ),
                        tool_registry=registry,
                        llm=adapter,
                    )
                    current_ctx[0] = ctx
                    assert _scope_for_tool(tc, builtin_proxy) == "computer_use"
                    await _apply_pre_tool_hook(tc, ctx)
                    request = replace(
                        FinalExecutableToolRequest.freeze(tc, policy_identity=builtin_proxy.policy_identity),
                        prepared_tool=builtin_proxy,
                    )
                    owned = replace(
                        ctx,
                        final_tool_request=request,
                        authorization_digest=request.digest,
                        authorization_policy_identity=request.policy_identity,
                    )
                    current_ctx[0] = owned
                    if async_service.tasks:
                        await asyncio.wait_for(asyncio.gather(*tuple(async_service.tasks)), timeout=20)
                    for sampler in async_service.samplers.values():
                        if sampler.tasks:
                            await asyncio.wait_for(asyncio.gather(*tuple(sampler.tasks)), timeout=20)
                    if mutate_auth:
                        owner.record_accepted_message(
                            "user", "New restriction after scoring.", turn_id="t1", message_id="m2", acceptance_order=1
                        )
                    action = GuardianAction.from_tool_request(
                        request, owned, mcp_metadata={"server": builtin_proxy.server_name, "tool_name": tool_def.name}
                    )
                    assert _scope_for_action(action) == "computer_use"
                    before = len(http_requests)
                    resp = await asyncio.wait_for(review_tool_request(request, owned, registry), timeout=30)
                    assert resp is not None and resp.get("action") == "approve"
                    return [req["model"] for req in http_requests[before:]]

                # Call #1: Luna scores async, js_executions=1 -> initial_cua_call (no sync codex-auto-review)
                models_call_1 = await _run_call("builtin-1", "low")
                assert async_service.progress.js_executions == 1
                assert "codex-auto-review" not in models_call_1
                assert async_service.audit[-1]["reason"] == "initial_cua_call"

                # Call #2: Luna scores low, js_executions=2 -> low_risk cache hit (no sync codex-auto-review)
                models_call_2 = await _run_call("builtin-2", "low")
                assert async_service.progress.js_executions == 2
                assert "codex-auto-review" not in models_call_2
                assert async_service.audit[-1]["reason"] == "low_risk"

                # Call #3: Luna scores high -> falls back to synchronous codex-auto-review
                models_call_3 = await _run_call("builtin-3", "high")
                assert async_service.progress.js_executions == 3
                assert "codex-auto-review" in models_call_3

                # Call #4: Luna scores low, but authorization changes before review -> sync fallback
                models_call_4 = await _run_call("builtin-4", "low", mutate_auth=True)
                assert async_service.progress.js_executions == 4
                assert "codex-auto-review" in models_call_4
        finally:
            await async_service.aclose()
            await sync_service.aclose()

        # 2. Same-name external MCP server named "cua_repl" MUST NOT get computer_use scope
        owner_ext = GuardianEvidenceOwner()
        owner_ext.record_accepted_message("user", "Run external MCP.", turn_id="t2", message_id="m1", acceptance_order=0)
        sync_ext = GuardianReviewService(owner_ext.snapshot)
        current_ext = [None]
        async_ext = GuardianAsyncService(
            owner_ext.snapshot,
            context_source=lambda: current_ext[0],
            reviews_source=lambda: sync_ext.reviews,
        )
        registry_ext = ToolRegistry()
        registry_ext.register(external_proxy)
        try:
            with patch("backend.agent.runtime._DEFAULT_RUNTIME", runtime), patch.object(
                SkillLoader, "_search_dirs", return_value=[]
            ):
                tc = ToolCallEvent(id="ext-1", name=external_proxy.name, arguments={"code": "void 0;"})
                ctx = ToolExecutionContext(
                    PermissionContext(
                        mode="confirm",
                        approval_policy="on-request",
                        sandbox_mode="workspace-write",
                        workspace_root=work,
                    ),
                    workspace_root=work,
                    conversation_id="conv-ext-cua",
                    session_id="conv-ext-cua",
                    turn_id="t2",
                    tool_call_id=tc.id,
                    model_execution=parent,
                    sandbox_policy=SandboxPolicy.workspace_default(work),
                    artifact_store=artifacts,
                    cancel_event=asyncio.Event(),
                    run_context=RunContext(
                        agent_runtime=runtime,
                        guardian_review_service=sync_ext,
                        guardian_async_service=async_ext,
                    ),
                    tool_registry=registry_ext,
                    llm=adapter,
                )
                current_ext[0] = ctx
                assert _scope_for_tool(tc, external_proxy) == "mcp"
                before_ext = len(http_requests)
                await _apply_pre_tool_hook(tc, ctx)
                request = replace(
                    FinalExecutableToolRequest.freeze(tc, policy_identity=external_proxy.policy_identity),
                    prepared_tool=external_proxy,
                )
                owned = replace(
                    ctx,
                    final_tool_request=request,
                    authorization_digest=request.digest,
                    authorization_policy_identity=request.policy_identity,
                )
                current_ext[0] = owned
                action = GuardianAction.from_tool_request(
                    request, owned, mcp_metadata={"server": external_proxy.server_name, "tool_name": tool_def.name}
                )
                assert _scope_for_action(action) == "mcp"
                resp = await asyncio.wait_for(review_tool_request(request, owned, registry_ext), timeout=30)
                assert resp is not None and resp.get("action") == "approve"
                ext_models = [req["model"] for req in http_requests[before_ext:]]
                assert async_ext.progress.js_executions == 0
                assert "gpt-5.6-luna" not in ext_models
                assert "codex-auto-review" in ext_models
        finally:
            await async_ext.aclose()
            await sync_ext.aclose()
            await adapter.aclose()
            await runtime.aclose(release_lease=True)
