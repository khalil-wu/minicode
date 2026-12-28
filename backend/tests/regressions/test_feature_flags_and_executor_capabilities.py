"""Wave A1 parity regression tests for:
- AUDIT261204-W11RPC-13 (9 local feature runtimes + 7 Report-48 specs + 2 missing specs - zombie key)
- AUDIT261204-W11CRT-02 (plugin commands/*.md migration + executor trusted inline mcp_tool hook routing)
- AUDIT261204-W11CRT-07 (local exec-server ShellSnapshotV2 cache/prewarm/retry/credential masking + local capabilities)
- AUDIT261204-W11CRT-08 (code-mode-runtime BoundedOutput head/tail retention + multimodal byte budgets)
"""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
import base64
import io
import json
import os
from pathlib import Path
import shutil
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
from PIL import Image
import pytest

from backend.agent.attachment_policy import (
    UNSUPPORTED_LOW_DETAIL_PLACEHOLDER,
    image_preparation_mode,
    resolve_image_detail,
)
from backend.agent.code_execution_vm import CodeVM
from backend.agent.context import ContextBuilder
from backend.agent.loop_components import (
    bind_step_preempt_token,
    instant_interrupt_enabled,
    interrupt_on_cancel_enabled,
)
from backend.agent.state import AgentState
from backend.app_server.turn_bridge import (
    _approval_decision_to_minicode,
    _minicode_approval_to_codex_request,
    without_notification_media,
    without_raw_response_item_media,
    without_thread_item_media,
)
from backend.config import LLMSettings, TokenBudget
from backend.feature_flags import DEFAULT_FEATURE_FLAGS, FEATURE_SPECS, FeatureFlags
from backend.hooks.environment import with_executor_plugin_hooks
from backend.hooks.manager import HookManager
from backend.llm.base import LLMMessage
from backend.llm.openai_adapter import OpenAIAdapter
from backend.mcp.approval import (
    build_mcp_tool_approval_elicitation_request,
    parse_mcp_tool_approval_answers,
)
from backend.mcp.client import MCPCallResult, MCPToolDef
from backend.mcp.environment_runtime import (
    MCP_STARTUP_POLICY_DEFER_CACHED_SERVERS,
    MCP_STARTUP_POLICY_DEFER_CACHED_STDIO,
    MCP_STARTUP_POLICY_EAGER,
    _resolve_mcp_startup_policy,
)
from backend.mcp.manager import MCPServerConfig, MCPServerManager
from backend.mcp.registry import MCPToolProxy
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.plugins.bundled_hooks import is_allowlisted_bundled_cleanup_hook
from backend.plugins.command_migration import (
    CLAUDE_PLUGIN_REWRITE_PROFILE,
    CommandMigrationProfile,
    MAX_MIGRATED_COMMAND_SKILL_BYTES,
    migrate_plugin_commands,
    migrated_command_skills_root,
)
from backend.plugins.executor_hooks import (
    executor_plugin_hook_sources,
    executor_plugin_hook_sources_v2,
)
from backend.plugins.manifest import plugin_skill_sources
from backend.plugins.store import PluginStore
from backend.tools.code_execution import (
    BOUNDED_OUTPUT_MAX_AUDIO_BYTES,
    BOUNDED_OUTPUT_MAX_BYTES,
    BOUNDED_OUTPUT_MAX_IMAGE_BYTES,
    BOUNDED_OUTPUT_MAX_ITEMS,
    CODE_MODE_OMISSION_PREFIX,
    _budget_code_mode_output,
)
from backend.workspace.executor_paths import ExecutorPath
from backend.workspace.executor_local import (
    CREDENTIAL_MASKING_FALLBACK_WARNING,
    MAX_CACHED_SNAPSHOTS,
    LocalExecutionEnvironmentBackend,
    LocalProcessBackend,
    ShellSnapshotCache,
    _ShellSnapshot,
)


def _make_valid_png_b64() -> str:
    buf = io.BytesIO()
    Image.new("RGB", (4, 4), (255, 0, 0)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


PNG_B64 = _make_valid_png_b64()


# =============================================================================
# 1. AUDIT261204-W11RPC-13
# =============================================================================


def test_w11rpc13_feature_registry_complete_and_zombie_removed():
    runtime_nine = {
        "unified_image_budget": ("stable", True),
        "retain_client_tool_outputs": ("stable", True),
        "untrusted_as_tool_output": ("stable", True),
        "tool_call_mcp_elicitation": ("stable", True),
        "auth_elicitation": ("stable", True),
        "instant_interrupt": ("underDevelopment", True),
        "interrupt_on_cancel": ("underDevelopment", False),
        "omit_app_server_notification_media": ("underDevelopment", False),
        "mcp_lazy_stdio_startup": ("underDevelopment", False),
    }
    report48_seven = (
        "app_server_websocket_compression",
        "external_agent_memory_import",
        "local_thread_store_compression",
        "apps_early_resource_discovery",
        "executor_capability_discovery_v2",
        "skip_host_skill_discovery",
        "guardian_native_multi_agent_history",
    )
    previously_unregistered = (
        "guardian_denial_reconsideration",
        "mcp_connection_sharing",
    )
    for key, (stage, default_enabled) in runtime_nine.items():
        assert key in FEATURE_SPECS
        assert FEATURE_SPECS[key].stage == stage
        assert DEFAULT_FEATURE_FLAGS[key] is default_enabled
    for key in (*report48_seven, *previously_unregistered):
        assert key in FEATURE_SPECS
        assert key in DEFAULT_FEATURE_FLAGS
    assert "agent_trace_export_v1" not in FEATURE_SPECS
    assert "agent_trace_export_v1" not in DEFAULT_FEATURE_FLAGS


def test_w11rpc13_unified_image_budget_policy_and_projection(tmp_path):
    assert image_preparation_mode(FeatureFlags({"unified_image_budget": True})) == "unified_budget"
    assert image_preparation_mode(FeatureFlags({"unified_image_budget": False})) == "detail_based"

    assert resolve_image_detail("low", unified_budget=True) == ("original", None)
    assert resolve_image_detail("auto", unified_budget=True) == ("original", None)
    assert resolve_image_detail("low", unified_budget=False) == (None, UNSUPPORTED_LOW_DETAIL_PLACEHOLDER)
    assert resolve_image_detail("high", unified_budget=False) == ("high", None)

    llm = SimpleNamespace(
        _settings=LLMSettings(api_key="fixture", supports_image_detail_original=True)
    )
    builder = ContextBuilder(llm=llm, token_budget=TokenBudget(total=64000), workspace_root=tmp_path)
    builder._history.append(
        LLMMessage(
            role="user",
            content="inspect",
            images=[{"media_type": "image/png", "data": PNG_B64, "detail": "low"}],
        )
    )

    state = AgentState(user_message="inspect", workspace_root=tmp_path)
    builder._feature_flags = FeatureFlags({"unified_image_budget": True})
    unified_msgs = builder._render_prompt_messages(state, tmp_path)
    assert unified_msgs[-1].images[0]["detail"] == "original"

    builder._feature_flags = FeatureFlags({"unified_image_budget": False})
    detail_msgs = builder._render_prompt_messages(state, tmp_path)
    assert not detail_msgs[-1].images
    assert UNSUPPORTED_LOW_DETAIL_PLACEHOLDER in detail_msgs[-1].content


def test_w11rpc13_retain_client_tool_outputs_new_window_and_toggle(tmp_path):
    llm = SimpleNamespace(_settings=LLMSettings(api_key="fixture"))

    def make_builder(retain_enabled: bool) -> ContextBuilder:
        builder = ContextBuilder(llm=llm, token_budget=TokenBudget(total=64000), workspace_root=tmp_path)
        builder._feature_flags = FeatureFlags({"retain_client_tool_outputs": retain_enabled})
        builder._history.extend(
            [
                LLMMessage(role="user", content="check status"),
                LLMMessage(
                    role="tool",
                    content="retained client tool output payload",
                    tool_call_id=None,
                    name="client_tool",
                    provider_items=[
                        {
                            "type": "function_call_output",
                            "call_id": None,
                            "name": "client_tool",
                            "output": "retained client tool output payload",
                        }
                    ],
                ),
            ]
        )
        return builder

    builder_on = make_builder(True)
    builder_on.start_new_context_window(AgentState(user_message="check status", workspace_root=tmp_path))
    assert any("retained client tool output payload" in m.content for m in builder_on._history)

    builder_off = make_builder(False)
    builder_off.start_new_context_window(AgentState(user_message="check status", workspace_root=tmp_path))
    assert not any("retained client tool output payload" in m.content for m in builder_off._history)


def test_w11rpc13_untrusted_as_tool_output_responses_serialization():
    adapter = OpenAIAdapter(LLMSettings(api_key="fixture", model="gpt-5", wire_api="responses"))
    msg = LLMMessage(
        role="tool",
        content="untrusted payload",
        tool_call_id=None,
        name="additional_context",
        provider_items=[
            {
                "type": "function_call_output",
                "call_id": None,
                "name": "additional_context",
                "namespace": "user",
                "output": "untrusted payload",
            }
        ],
    )
    items = adapter._build_responses_input([msg])
    assert any(
        item.get("type") == "function_call_output"
        and item.get("call_id") is None
        and item.get("name") == "additional_context"
        and item.get("namespace") == "user"
        and item.get("output") == "untrusted payload"
        for item in items
    )


def test_w11rpc13_tool_call_mcp_elicitation_and_fallback_toggle():
    spec_args = {
        "title": "bug",
        "mcp_approval": {
            "server": "demo",
            "tool_name": "create_issue",
            "tool_title": "Create Issue",
            "tool_description": "Creates an issue",
            "connector_id": "conn_demo",
            "connector_name": "Demo App",
            "annotations": {"destructiveHint": True, "openWorldHint": True},
        },
    }
    method_on, params_on = _minicode_approval_to_codex_request(
        "thr_1",
        "turn_1",
        "call_mcp_1",
        "mcp__demo__create_issue",
        spec_args,
        tool_call_mcp_elicitation=True,
    )
    assert method_on == "mcpServer/elicitation/request"
    assert params_on["serverName"] == "demo"
    assert params_on["_meta"]["codex_approval_kind"] == "mcp_tool_call"

    method_off, params_off = _minicode_approval_to_codex_request(
        "thr_1",
        "turn_1",
        "call_mcp_1",
        "mcp__demo__create_issue",
        spec_args,
        tool_call_mcp_elicitation=False,
    )
    assert method_off == "item/tool/requestUserInput"
    assert params_off["questions"]
    qid = params_off["questions"][0]["id"]
    parsed = parse_mcp_tool_approval_answers(
        {qid: {"answers": ["Approve Once"]}},
        question_id=qid,
    )
    assert parsed == {"action": "approve"}

    mapped_fallback = _approval_decision_to_minicode(
        method_off,
        {"answers": {qid: {"answers": ["Approve Once"]}}},
        tool_name="mcp__demo__create_issue",
        spec_args=spec_args,
    )
    assert mapped_fallback["action"] == "approve"

    mapped_cancel = _approval_decision_to_minicode(
        method_on,
        {"action": "cancel", "_meta": {"cancellation_reason": "user aborted"}},
        tool_name="mcp__demo__create_issue",
        spec_args=spec_args,
    )
    assert mapped_cancel["action"] == "reject"
    assert mapped_cancel["cancellation_reason"] == "user aborted"

    direct_req = build_mcp_tool_approval_elicitation_request(
        thread_id="thr_1",
        turn_id="turn_1",
        request_id="call_mcp_1",
        server="demo",
        tool_name="create_issue",
        tool_params={"title": "bug"},
    )
    assert direct_req["mode"] == "form"
    assert direct_req["_meta"]["codex_approval_kind"] == "mcp_tool_call"


@pytest.mark.asyncio
async def test_w11rpc13_auth_elicitation_triggers_and_gates_by_feature_flag():
    elicitation_calls: list[dict] = []
    refreshed: list[str] = []

    async def fake_elicitation(payload: dict) -> dict:
        elicitation_calls.append(payload)
        return {"action": "accept"}

    async def fake_refresh(server_name: str) -> None:
        refreshed.append(server_name)

    client = SimpleNamespace(
        connected=True,
        call_tool=AsyncMock(
            return_value=MCPCallResult(
                content=[{"type": "text", "text": "401 unauthorized: connector requires re-authentication"}],
                is_error=True,
                meta={
                    "_codex_apps": {
                        "connector_auth_failure": {
                            "is_auth_failure": True,
                            "connector_id": "conn_linear",
                            "auth_reason": "reauthentication_required",
                            "install_url": "https://auth.example.test/connect",
                        }
                    }
                },
            )
        ),
        _elicitation_handler=fake_elicitation,
    )
    fake_manager = SimpleNamespace(
        refresh_server=fake_refresh,
        get_server_contract=lambda name: None,
        catalog_is_cached=lambda name: False,
        get_client=lambda name: client,
        registry_version=1,
        _elicitation_handler=fake_elicitation,
        _feature_flags=None,
    )
    tool_def = MCPToolDef(
        name="list_tickets",
        description="List tickets",
        input_schema={"type": "object"},
        meta={"connector_id": "conn_linear", "connector_name": "Linear"},
    )
    proxy = MCPToolProxy("codex_apps", tool_def, client, manager=fake_manager)

    ctx_off = ToolExecutionContext(
        permission=PermissionContext(approval_policy="on-request"),
        model_execution=SimpleNamespace(
            config=SimpleNamespace(feature_flags=FeatureFlags({"auth_elicitation": False}))
        ),
    )
    res_off = await proxy.execute({}, context=ctx_off)
    assert res_off.is_error is True
    assert not elicitation_calls

    ctx_on = ToolExecutionContext(
        permission=PermissionContext(approval_policy="on-request"),
        model_execution=SimpleNamespace(
            config=SimpleNamespace(feature_flags=FeatureFlags({"auth_elicitation": True}))
        ),
    )
    res_on = await proxy.execute({}, context=ctx_on)
    assert len(elicitation_calls) == 1
    assert elicitation_calls[0]["mode"] == "url"
    assert elicitation_calls[0]["url"] == "https://auth.example.test/connect"
    assert refreshed == ["codex_apps"]
    assert "retry" in res_on.content.lower() or "linear" in res_on.content.lower()


@pytest.mark.asyncio
async def test_w11rpc13_instant_interrupt_and_interrupt_on_cancel_gating():
    rc_on = SimpleNamespace(
        model_execution=SimpleNamespace(
            config=SimpleNamespace(
                feature_flags=FeatureFlags({"instant_interrupt": True, "interrupt_on_cancel": True})
            )
        )
    )
    rc_off = SimpleNamespace(
        model_execution=SimpleNamespace(
            config=SimpleNamespace(
                feature_flags=FeatureFlags({"instant_interrupt": False, "interrupt_on_cancel": False})
            )
        )
    )
    assert instant_interrupt_enabled(rc_on) is True
    assert instant_interrupt_enabled(rc_off) is False
    assert interrupt_on_cancel_enabled(rc_on) is True
    assert interrupt_on_cancel_enabled(rc_off) is False

    steer_event = asyncio.Event()
    steer_event.set()

    class StubKernel:
        @contextmanager
        def steer_wake_event(self):
            yield steer_event

    kernel = StubKernel()
    ctx = ToolExecutionContext(permission=PermissionContext())
    req_meta: dict[str, object] = {}
    with bind_step_preempt_token(
        run_context=rc_on,
        tool_context=ctx,
        turn_kernel=kernel,
        llm_request_metadata=req_meta,
    ) as token_on:
        assert token_on is not None
        assert ctx.step_preempt_event is token_on
        assert req_meta["interrupt_on_cancel"] is True
        with kernel.steer_wake_event() as wake:
            assert wake is steer_event
        assert token_on.is_set()
    assert ctx.step_preempt_event is None

    req_meta_off: dict[str, object] = {}
    with bind_step_preempt_token(
        run_context=rc_off,
        tool_context=ctx,
        turn_kernel=kernel,
        llm_request_metadata=req_meta_off,
    ) as token_off:
        assert token_off is None
        assert ctx.step_preempt_event is None
        assert req_meta_off["interrupt_on_cancel"] is False
        with kernel.steer_wake_event() as wake:
            assert wake is None

    cancel_posts: list[str] = []

    def transport_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path.endswith("/cancel"):
            cancel_posts.append(str(request.url))
            return httpx.Response(200, json={"id": "resp_123", "status": "cancelled"})
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(transport_handler)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                api_key="fixture",
                base_url="https://api.fixture.invalid/v1",
                model="gpt-5",
                wire_api="responses",
            ),
            http_client=client,
        )
        adapter.configure_interrupt_on_cancel(False)
        assert adapter._interrupt_on_cancel_enabled({}) is False
        assert adapter._interrupt_on_cancel_enabled({"interrupt_on_cancel": True}) is True

        adapter.configure_interrupt_on_cancel(True)
        assert adapter._interrupt_on_cancel_enabled({}) is True
        assert adapter._interrupt_on_cancel_enabled({"interrupt_on_cancel": False}) is False
        cancelled_ok = await adapter._cancel_responses_http_in_flight(
            "resp_123",
            headers={},
            target_url="https://api.fixture.invalid/v1/responses",
        )
        assert cancelled_ok is True
        assert cancel_posts == ["https://api.fixture.invalid/v1/responses/resp_123/cancel"]


def test_w11rpc13_omit_app_server_notification_media_preserves_canonical():
    raw_item = {
        "type": "userMessage",
        "content": [
            {"type": "text", "text": "hello"},
            {"type": "image", "url": f"data:image/png;base64,{PNG_B64}"},
            {"type": "localImage", "path": "/tmp/a.png"},
        ],
    }
    stripped_item = without_thread_item_media(raw_item)
    # Matches Codex notification_media.rs:148-156: strips inline image/audio, keeps text & localImage path ref.
    assert [c["type"] for c in stripped_item["content"]] == ["text", "localImage"]
    assert len(raw_item["content"]) == 3

    raw_response = {
        "type": "function_call_output",
        "call_id": "call_1",
        "output": [
            {"type": "input_text", "text": "ok"},
            {"type": "input_image", "image_url": f"data:image/png;base64,{PNG_B64}"},
            {"type": "input_audio", "audio_url": "data:audio/wav;base64,AAAA"},
        ],
    }
    stripped_resp = without_raw_response_item_media(raw_response)
    assert stripped_resp["output"] == [{"type": "input_text", "text": "ok"}]

    notif = without_notification_media(
        "item/completed",
        {"threadId": "t1", "turnId": "u1", "item": raw_item},
    )
    assert [c["type"] for c in notif["item"]["content"]] == ["text", "localImage"]


@pytest.mark.asyncio
async def test_w11rpc13_mcp_lazy_stdio_startup_policy():
    assert (
        _resolve_mcp_startup_policy(
            is_subagent=True,
            feature_flags=FeatureFlags({"mcp_lazy_stdio_startup": False}),
            config_stack=None,
        )
        == MCP_STARTUP_POLICY_DEFER_CACHED_SERVERS
    )
    assert (
        _resolve_mcp_startup_policy(
            is_subagent=False,
            feature_flags=FeatureFlags({"mcp_lazy_stdio_startup": True}),
            config_stack=None,
        )
        == MCP_STARTUP_POLICY_DEFER_CACHED_STDIO
    )
    assert (
        _resolve_mcp_startup_policy(
            is_subagent=False,
            feature_flags=FeatureFlags({"mcp_lazy_stdio_startup": False}),
            config_stack=None,
        )
        == MCP_STARTUP_POLICY_EAGER
    )

    cached_tool = MCPToolDef(name="ping", description="Ping", input_schema={"type": "object"})

    launched: list[str] = []

    class FakeCatalog:
        tools = [cached_tool]
        resources = []
        resource_templates = []
        prompts = []

        def copy_tools(self):
            return list(self.tools)

    class FakeContext:
        def get(self, fallback=None):
            return FakeCatalog()

    mgr = MCPServerManager(startup_policy=MCP_STARTUP_POLICY_DEFER_CACHED_STDIO)
    mgr._capture_catalog_context = lambda cfg: mgr._catalog_contexts.setdefault(cfg.name, FakeContext())
    mgr._launch_server_startup = lambda state: launched.append(state.config.name)
    configs = [
        MCPServerConfig(name="local_stdio", transport="stdio", command="echo", args=["hi"], environment_id="local", required=False),
        MCPServerConfig(name="remote_http", transport="http", url="https://mcp.example.test/rpc", environment_id="local", required=False),
        MCPServerConfig(name="required_stdio", transport="stdio", command="echo", args=["hi"], environment_id="local", required=True),
        MCPServerConfig(name="codex_apps", transport="stdio", command="echo", args=["hi"], environment_id="local", required=False),
    ]
    for cfg in configs:
        mgr._catalog_contexts[cfg.name] = FakeContext()
        await mgr.ensure_server_startup(cfg)

    assert "local_stdio" in mgr._dormant_servers
    assert "local_stdio" not in launched
    assert set(launched) == {"remote_http", "required_stdio", "codex_apps"}


# =============================================================================
# 2. AUDIT261204-W11CRT-02
# =============================================================================


def test_w11crt02_plugin_command_migration_pipeline_and_store_materialize(tmp_path):
    plugin_src = tmp_path / "src_plugin"
    (plugin_src / ".claude-plugin").mkdir(parents=True)
    (plugin_src / ".claude-plugin" / "plugin.json").write_text(
        json.dumps({"name": "helper-plugin", "description": "Compat plugin"}),
        encoding="utf-8",
    )
    commands_dir = plugin_src / "commands"
    commands_dir.mkdir(parents=True)
    (commands_dir / "deploy.md").write_text(
        "---\ndescription: Deploy with Claude Code rules from CLAUDE.md\n---\n"
        "Always check CLAUDE.md before asking Claude Code to ship.\n",
        encoding="utf-8",
    )
    (commands_dir / "too_big.md").write_text(
        "---\ndescription: Huge command\n---\n" + ("x" * (MAX_MIGRATED_COMMAND_SKILL_BYTES + 200)),
        encoding="utf-8",
    )
    (commands_dir / "unsupported.md").write_text(
        "---\ndescription: Bad placeholder\n---\nRun !`git status` right now.\n",
        encoding="utf-8",
    )

    profile = CommandMigrationProfile(rewrite_profile=CLAUDE_PLUGIN_REWRITE_PROFILE)
    migrated_slugs = migrate_plugin_commands(plugin_src, profile=profile)
    assert len(migrated_slugs) == 1
    skill_md = migrated_command_skills_root(plugin_src) / migrated_slugs[0] / "SKILL.md"
    assert skill_md.is_file()
    content = skill_md.read_text(encoding="utf-8")
    assert len(content.encode("utf-8")) <= MAX_MIGRATED_COMMAND_SKILL_BYTES
    assert "AGENTS.md" in content
    assert "CLAUDE.md" not in content
    assert "Claude Code" not in content

    # Verify PluginStore.materialize automatically migrates commands and plugin_skill_sources discovers them.
    fresh_src = tmp_path / "fresh_plugin"
    shutil.copytree(plugin_src, fresh_src, ignore=shutil.ignore_patterns(".minicode-migrated"))
    store = PluginStore(tmp_path / "plugin_cache")
    stored = store.materialize(fresh_src, name="helper-plugin", marketplace="demo-mp")
    discovered_roots, _warnings = plugin_skill_sources(stored.path)
    assert any(".minicode-migrated/skills" in p.as_posix() for p in discovered_roots)


def test_w11crt02_executor_inline_mcp_cleanup_hook_admission_and_routing():
    handler = {"type": "mcp_tool", "server": "node_repl", "tool": "turn_ended"}
    assert (
        is_allowlisted_bundled_cleanup_hook(
            plugin_id="computer-use@openai-bundled",
            event="Stop",
            matcher=None,
            handler=handler,
        )
        is True
    )
    assert (
        is_allowlisted_bundled_cleanup_hook(
            plugin_id="unified-computer-use@openai-bundled",
            event="Stop",
            matcher=None,
            handler={"type": "mcp_tool", "server": "cua_repl", "tool": "turn_ended"},
        )
        is True
    )
    assert (
        is_allowlisted_bundled_cleanup_hook(
            plugin_id="untrusted@third-party",
            event="Stop",
            matcher=None,
            handler=handler,
        )
        is False
    )

    manifest = {
        "name": "computer-use",
        "hooks": {
            "Stop": [
                {
                    "hooks": [
                        {
                            "type": "mcp_tool",
                            "server": "node_repl",
                            "tool": "turn_ended",
                        },
                        {
                            "type": "command",
                            "command": "echo should_not_pass",
                        },
                    ]
                }
            ]
        },
    }
    discovery = SimpleNamespace(
        root=SimpleNamespace(
            id="computer-use@openai-bundled",
            environment_id="env_remote_1",
            path="/plugins/computer-use",
        ),
        bundle={
            "error": None,
            "plugin": {
                "manifest": {
                    "path": "/plugins/computer-use/.codex-plugin/plugin.json",
                    "contents": json.dumps(manifest),
                }
            },
        },
    )
    sources = executor_plugin_hook_sources([discovery])
    assert len(sources) == 1
    src = sources[0]
    assert src.mcp_environment_id == "env_remote_1"
    stop_hooks = src.hooks["stop"][0]["hooks"]
    assert len(stop_hooks) == 1
    assert stop_hooks[0]["type"] == "mcp_tool"
    assert stop_hooks[0]["tool"] == "turn_ended"

    # Allowlisted codex_apps cleanup hook requires matching connector_id + _codex_apps.resource_uri
    apps_manifest = {
        "name": "browser",
        "hooks": {
            "Stop": [
                {
                    "hooks": [
                        {
                            "type": "mcp_tool",
                            "server": "codex_apps",
                            "tool": "browser.turn_ended",
                        }
                    ]
                }
            ]
        },
    }
    apps_v2_ok = executor_plugin_hook_sources_v2(
        [
            {
                "environmentId": "env_local",
                "result": {
                    "plugins": [
                        {
                            "id": "browser@openai-curated-remote",
                            "root": "/plugins/browser",
                            "files": {
                                "manifest": {
                                    "path": "/plugins/browser/.codex-plugin/plugin.json",
                                    "contents": json.dumps(apps_manifest),
                                }
                            },
                        }
                    ]
                },
            }
        ],
        lookup_enabled_tool=lambda server, tool: {
            "connector_id": "connector_openai_browser",
            "_meta": {"_codex_apps": {"resource_uri": "codex://apps/browser/cleanup"}},
        }
        if (server, tool) == ("codex_apps", "browser.turn_ended")
        else None,
    )
    assert len(apps_v2_ok) == 1
    assert apps_v2_ok[0].mcp_environment_id == "local"
    assert apps_v2_ok[0].mcp_metadata == {"_codex_apps": {"resource_uri": "codex://apps/browser/cleanup"}}

    # Non-allowlisted plugin must be rejected by v2 snapshot admission
    apps_v2_rejected = executor_plugin_hook_sources_v2(
        [
            {
                "environmentId": "env_local",
                "result": {
                    "plugins": [
                        {
                            "id": "untrusted-app@third-party",
                            "root": "/plugins/browser-app",
                            "files": {
                                "manifest": {
                                    "path": "/plugins/browser-app/.codex-plugin/plugin.json",
                                    "contents": json.dumps(apps_manifest),
                                }
                            },
                        }
                    ]
                },
            }
        ],
        lookup_enabled_tool=lambda server, tool: {
            "connector_id": "connector_openai_browser",
            "_meta": {"_codex_apps": {"resource_uri": "codex://apps/browser/cleanup"}},
        }
        if (server, tool) == ("codex_apps", "browser.turn_ended")
        else None,
    )
    assert apps_v2_rejected == []

    # Merge admitted sources into HookManager and verify environment_id propagation
    base_mgr = HookManager()
    ctx = ToolExecutionContext(permission=PermissionContext())
    merged = with_executor_plugin_hooks(ctx, sources, parent=base_mgr)
    assert merged is not None
    entries = merged.hooks.get("stop", [])
    assert any(
        entry.hook_type == "mcp_tool" and entry.environment_id == "env_remote_1"
        for entry in entries
    )


# =============================================================================
# 3. AUDIT261204-W11CRT-07
# =============================================================================


@pytest.mark.asyncio
async def test_w11crt07_local_executor_capabilities_and_discovery_v2(tmp_path):
    backend = LocalExecutionEnvironmentBackend()
    info = await backend.info()
    caps = info["capabilities"]
    assert caps["shellSnapshotV2"] is (os.name != "nt")
    assert caps["capabilityDiscoverySandbox"] is True
    assert caps["capabilityDiscoveryV2"] is True
    assert caps["environmentConfigRead"] is True
    assert caps["httpHeaderEnvVars"] is True

    cwd_uri = tmp_path.resolve().as_uri()
    v2 = await backend.discover_capabilities_v2(cwd=cwd_uri)
    assert isinstance(v2["plugins"], list)
    assert isinstance(v2["skills"], list)
    assert v2["sandboxApplied"] is False

    cfg = await backend.environment_config_read(cwd=cwd_uri)
    assert isinstance(cfg["config"]["layers"], list)
    assert isinstance(cfg["requirements"]["layers"], list)
    await backend.aclose()


@pytest.mark.asyncio
async def test_w11crt07_shell_snapshot_cache_lru_prewarm_retry_and_replay(tmp_path, monkeypatch):
    cwd_uri = tmp_path.resolve().as_uri()
    # 1. 16-slot LRU eviction via real prewarm()
    cache = ShellSnapshotCache(max_entries=MAX_CACHED_SNAPSHOTS, retry_backoff_seconds=0.005)
    shell_path = shutil.which("bash") or "/bin/bash"

    async def fast_capture(req, *, cwd, env, env_policy, sandbox, prewarmed):
        return _ShellSnapshot(
            prewarmed=prewarmed,
            state=f"export SNAP_{req.scope_id}=1\n",
            file_source=False,
            environment={"SNAP": req.scope_id},
        )

    monkeypatch.setattr(cache, "_run_capture", fast_capture)
    for idx in range(MAX_CACHED_SNAPSHOTS + 2):
        task = cache.prewarm(
            {"scopeId": f"scope_{idx}", "shell": {"name": "bash", "path": shell_path}},
            cwd=cwd_uri,
        )
        await task
    assert cache.cached_count() == MAX_CACHED_SNAPSHOTS
    kept_scopes = {key[0] for key in cache._entries.keys()}
    assert "scope_0" not in kept_scopes
    assert "scope_1" not in kept_scopes
    assert f"scope_{MAX_CACHED_SNAPSHOTS + 1}" in kept_scopes
    await cache.aclose()

    # 2. Non-blocking prewarm with 3 retry attempts
    retry_cache = ShellSnapshotCache(retry_backoff_seconds=0.01, max_attempts=3)
    calls = 0

    async def flaky_capture(req, *, cwd, env, env_policy, sandbox, prewarmed):
        nonlocal calls
        calls += 1
        if calls < 3:
            raise RuntimeError(f"transient failure {calls}")
        return _ShellSnapshot(
            prewarmed=prewarmed,
            state="export SNAPSHOT_RETRIED=ok\n",
            file_source=False,
            environment={"SNAPSHOT_RETRIED": "ok"},
        )

    monkeypatch.setattr(retry_cache, "_run_capture", flaky_capture)
    raw_req = {"scopeId": "retry-scope", "shell": {"name": "bash", "path": shell_path}}
    task = retry_cache.prewarm(raw_req, cwd=cwd_uri, env=dict(os.environ))
    snap = await task
    assert calls == 3
    assert snap is not None and snap.prewarmed is True
    assert retry_cache.cached_count() == 1
    await retry_cache.aclose()

    # 3. Real local shell snapshot replay + credential masking warn fallback
    if os.name != "nt" and Path(shell_path).exists():
        process_backend = LocalProcessBackend()
        try:
            proc = await process_backend.start(
                [shell_path, "-lc", "echo SNAP_OK:$MY_BROKERED_SECRET"],
                cwd_uri,
                sandbox=None,
                process_id="snap-proc-1",
                env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "MY_BROKERED_SECRET": "tok_masked_123"},
                tty=False,
                shell_snapshot={
                    "scopeId": "real-replay-scope",
                    "shell": {"name": "bash", "path": shell_path},
                    "credentialMaskingFailureMode": "warn",
                },
            )
            assert proc.process_id == "snap-proc-1"
            await asyncio.wait_for(proc.watch_task, timeout=10)
            stdout = b"".join(c.chunk for c in proc.output if c.stream == "stdout").decode("utf-8", errors="replace")
            assert "SNAP_OK:tok_masked_123" in stdout
            assert process_backend.snapshot_cache.cached_count() >= 1

            # Verify protected credential masking replay + Warn/Fail fallback behavior
            class StubCredentialBroker:
                def apply_to_env(self, env: dict[str, str]) -> None:
                    if "API_TOKEN" in env:
                        env["API_TOKEN"] = "masked_placeholder_tok"

                def brokered_env_keys(self, env: dict[str, str]) -> list[str]:
                    return ["API_TOKEN"] if "API_TOKEN" in env else []

                def restore_brokered_text(self, value: str) -> str:
                    return value.replace("masked_placeholder_tok", "real_secret_val")

                def virtualize_brokered_text(self, text: str, env: dict[str, str]) -> str:
                    return text.replace("real_secret_val", "masked_placeholder_tok")

            broker = StubCredentialBroker()
            masked_proc = await process_backend.start(
                [shell_path, "-lc", "echo MASKED_VAL:$API_TOKEN"],
                cwd_uri,
                sandbox=None,
                process_id="snap-masked-1",
                env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "API_TOKEN": "real_secret_val"},
                tty=False,
                shell_snapshot={
                    "scopeId": "masked-replay-scope",
                    "shell": {"name": "bash", "path": shell_path},
                    "credentialMaskingFailureMode": "warn",
                },
                credential_broker=broker,
            )
            await asyncio.wait_for(masked_proc.watch_task, timeout=10)
            masked_stdout = b"".join(c.chunk for c in masked_proc.output if c.stream == "stdout").decode("utf-8", errors="replace")
            assert "MASKED_VAL:masked_placeholder_tok" in masked_stdout

            # Verify Warn fallback emits CREDENTIAL_MASKING_FALLBACK_WARNING when protected capture fails
            broken_backend = LocalProcessBackend()

            async def always_fail(*_args, **_kwargs):
                raise RuntimeError("capture unavailable")

            monkeypatch.setattr(broken_backend.snapshot_cache, "_run_capture", always_fail)
            try:
                warn_proc = await broken_backend.start(
                    [shell_path, "-lc", "echo FALLBACK_RAN:$API_TOKEN"],
                    cwd_uri,
                    sandbox=None,
                    process_id="snap-warn-1",
                    env={
                        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                        "API_TOKEN": "masked_placeholder_tok",
                    },
                    tty=False,
                    shell_snapshot={
                        "scopeId": "warn-scope",
                        "shell": {"name": "bash", "path": shell_path},
                        "credentialMaskingFailureMode": "warn",
                    },
                    credential_broker=broker,
                )
                await asyncio.wait_for(warn_proc.watch_task, timeout=10)
                stderr = b"".join(c.chunk for c in warn_proc.output if c.stream == "stderr").decode("utf-8", errors="replace")
                stdout2 = b"".join(c.chunk for c in warn_proc.output if c.stream == "stdout").decode("utf-8", errors="replace")
                assert CREDENTIAL_MASKING_FALLBACK_WARNING in stderr
                assert "FALLBACK_RAN:real_secret_val" in stdout2
            finally:
                await broken_backend.close()
        finally:
            await process_backend.close()


# =============================================================================
# 4. AUDIT261204-W11CRT-08
# =============================================================================


@pytest.mark.asyncio
async def test_w11crt08_bounded_output_over_1mib_keeps_head_tail_without_rangeerror():
    vm = CodeVM()
    try:
        code = (
            'const head = "A".repeat(524288);'
            'const mid = "M".repeat(1048576);'
            'const tail = "Z".repeat(524288);'
            'text(head + mid + tail);'
            'text("after_large");'
        )
        packet = await vm.step("start", {"code": code, "tools": [], "storage": {}})
        assert packet["done"] is True
        assert packet["error"] == ""
        texts = [item["text"] for item in packet["output"] if item["kind"] == "text"]
        assert texts[0] == "A" * 524288
        assert texts[1].startswith(CODE_MODE_OMISSION_PREFIX)
        assert "omitted 1048587 text bytes" in texts[1] or "omitted 10485" in texts[1]
        assert texts[-1] == "after_large"
        retained_payload_bytes = sum(
            len(t.encode("utf-8")) for t in texts if not t.startswith(CODE_MODE_OMISSION_PREFIX)
        )
        assert retained_payload_bytes <= BOUNDED_OUTPUT_MAX_BYTES
    finally:
        vm.close()


@pytest.mark.asyncio
async def test_w11crt08_bounded_output_utf8_emoji_boundary_and_32k_item_limit():
    vm = CodeVM()
    try:
        half = BOUNDED_OUTPUT_MAX_BYTES // 2
        code = (
            f'const s = "a".repeat({half - 1}) + "😀".repeat(300000) + "END";'
            'text(s);'
        )
        packet = await vm.step("start", {"code": code, "tools": [], "storage": {}})
        assert packet["done"] is True and packet["error"] == ""
        texts = [item["text"] for item in packet["output"] if item["kind"] == "text"]
        assert texts[0] == "a" * (half - 1)
        assert any(t.startswith(CODE_MODE_OMISSION_PREFIX) for t in texts)
        assert texts[-1].endswith("END")
        for t in texts:
            t.encode("utf-8", errors="strict")
    finally:
        vm.close()

    vm2 = CodeVM()
    try:
        code2 = (
            f'for (let i = 0; i < {BOUNDED_OUTPUT_MAX_ITEMS}; i++) text("");'
            'text("last");'
        )
        packet2 = await vm2.step("start", {"code": code2, "tools": [], "storage": {}})
        assert packet2["done"] is True and packet2["error"] == ""
        out = packet2["output"]
        assert out[-1] == {"kind": "text", "text": "last"}
        notices = [item["text"] for item in out if item["kind"] == "text" and item["text"].startswith(CODE_MODE_OMISSION_PREFIX)]
        assert len(notices) == 1
        assert "discarded 2 text segments, 0 images, 0 audio items" in notices[0]
        assert len(out) == BOUNDED_OUTPUT_MAX_ITEMS
    finally:
        vm2.close()


@pytest.mark.asyncio
async def test_w11crt08_image_and_audio_independent_byte_budgets_and_reclaim():
    vm = CodeVM()
    try:
        code = (
            'const prefix = "data:image/png;base64,";'
            f'const big = prefix + "A".repeat({BOUNDED_OUTPUT_MAX_IMAGE_BYTES} - prefix.length - 10);'
            'image(big);'
            'generatedImage({ image_url: prefix + "B".repeat(100), output_hint: "hint_kept" });'
            'await yield_control();'
            'image(prefix + "C".repeat(100));'
        )
        packet = await vm.step("start", {"code": code, "tools": [], "storage": {}})
        assert packet["done"] is True and packet["error"] == ""
        out = packet["output"]
        yield_idx = next(i for i, item in enumerate(out) if item["kind"] == "yield")
        first_obs = out[:yield_idx]
        second_obs = out[yield_idx + 1 :]
        assert sum(1 for item in first_obs if item["kind"] == "image") == 1
        assert any(
            item["kind"] == "text"
            and item["text"].startswith(CODE_MODE_OMISSION_PREFIX)
            and "1 images" in item["text"]
            for item in first_obs
        )
        assert any(item["kind"] == "text" and item["text"] == "hint_kept" for item in first_obs)
        assert sum(1 for item in second_obs if item["kind"] == "image") == 1
    finally:
        vm.close()

    vm_reclaim = CodeVM()
    try:
        half = BOUNDED_OUTPUT_MAX_ITEMS // 2
        code_reclaim = (
            'const prefix = "data:image/png;base64,";'
            f'for (let i = 0; i < {half}; i++) text("");'
            f'image(prefix + "I".repeat({BOUNDED_OUTPUT_MAX_IMAGE_BYTES} - prefix.length));'
            f'for (let i = 0; i < {half - 1}; i++) text("");'
            'image(prefix + "R".repeat(32));'
        )
        pkt = await vm_reclaim.step("start", {"code": code_reclaim, "tools": [], "storage": {}})
        assert pkt["done"] is True and pkt["error"] == ""
        out = pkt["output"]
        assert out[-1]["kind"] == "image"
        assert out[-1]["image_url"].endswith("R" * 32)
        notices = [item["text"] for item in out if item["kind"] == "text" and item["text"].startswith(CODE_MODE_OMISSION_PREFIX)]
        assert len(notices) == 1 and "1 images" in notices[0]
    finally:
        vm_reclaim.close()

    vm_audio = CodeVM()
    try:
        chunk_bytes = 16 * 1024 * 1024
        assert 3 * chunk_bytes < BOUNDED_OUTPUT_MAX_AUDIO_BYTES < 4 * chunk_bytes
        code_audio = (
            'const prefix = "data:audio/wav;base64,";'
            f'const clip = prefix + "A".repeat({chunk_bytes} - prefix.length);'
            'audio(clip); audio(clip); audio(clip); audio(clip);'
        )
        pkt_a = await vm_audio.step("start", {"code": code_audio, "tools": [], "storage": {}})
        assert pkt_a["done"] is True and pkt_a["error"] == ""
        out_a = pkt_a["output"]
        assert sum(1 for item in out_a if item["kind"] == "audio") == 3
        assert any(
            item["kind"] == "text"
            and item["text"].startswith(CODE_MODE_OMISSION_PREFIX)
            and "1 audio items" in item["text"]
            for item in out_a
        )
    finally:
        vm_audio.close()

    vm_scatter = CodeVM()
    try:
        code_scatter = (
            'const prefix = "data:image/png;base64,";'
            f'const full = prefix + "F".repeat({BOUNDED_OUTPUT_MAX_IMAGE_BYTES} - prefix.length);'
            'const drop = prefix + "D".repeat(16);'
            'image(full);'
            'for (let i = 0; i < 6; i++) { text("sep" + i); image(drop); }'
        )
        pkt_s = await vm_scatter.step("start", {"code": code_scatter, "tools": [], "storage": {}})
        assert pkt_s["done"] is True and pkt_s["error"] == ""
        notices = [item["text"] for item in pkt_s["output"] if item["kind"] == "text" and item["text"].startswith(CODE_MODE_OMISSION_PREFIX)]
        assert len(notices) == 1
        assert "across this observation, " in notices[0]
        assert "6 images" in notices[0]
    finally:
        vm_scatter.close()


def test_w11crt08_outer_token_budget_preserves_collector_omission_notice():
    notice = (
        "[Code Mode session output limit reached: omitted 500000 text bytes; "
        "discarded 10 text segments, 1 images, 0 audio items]"
    )
    items = [
        {"type": "input_text", "text": "HEAD " + ("x" * 2000)},
        {"type": "input_text", "text": notice},
        {"type": "input_text", "text": ("y" * 2000) + " TAIL"},
    ]
    rendered = _budget_code_mode_output(
        items,
        status="Script completed",
        wall_time=0.2,
        max_tokens=32,
        original_supported=True,
    )
    assert any(item.get("text") == notice for item in rendered)
