from __future__ import annotations

import asyncio
import base64
import io
import json
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from PIL import Image

from backend.agent.attachment_policy import (
    UNSUPPORTED_LOW_DETAIL_PLACEHOLDER,
    image_preparation_mode,
    resolve_image_detail,
)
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
from backend.llm.base import LLMMessage
from backend.llm.openai_adapter import OpenAIAdapter
from backend.mcp.approval import build_mcp_tool_approval_elicitation_request, parse_mcp_tool_approval_answers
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
from backend.services.feature_flag_settings_service import (
    FeatureFlagSettingsError,
    get_feature_flag_settings,
    update_feature_flag_settings,
)


def _make_valid_png_b64() -> str:
    buf = io.BytesIO()
    Image.new("RGB", (4, 4), (255, 0, 0)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


PNG_B64 = _make_valid_png_b64()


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


def test_unified_exec_excluded_from_experimental_flags_and_rejects_user_disable(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    settings_file = tmp_path / "settings.json"
    # Legacy settings file containing unified_exec=false must still load safely.
    settings_file.write_text(json.dumps({"features": {"unified_exec": False}}), encoding="utf-8")
    monkeypatch.setattr("backend.config_helpers.SETTINGS_FILE", settings_file)

    payload = get_feature_flag_settings()
    assert "unified_exec" not in {flag["name"] for flag in payload["flags"]}
    assert payload["effective"]["unified_exec"] == {"enabled": True}
    assert payload["overrides"]["unified_exec"] is False

    async def _allow_hook(**_kwargs: str) -> None:
        return None

    # Reject attempting to persist unified_exec=False via user settings API.
    with pytest.raises(FeatureFlagSettingsError) as exc_info:
        asyncio.run(
            update_feature_flag_settings(
                {"unified_exec": False},
                settings_file=settings_file,
                config_change_hook=_allow_hook,
            )
        )
    assert exc_info.value.status_code == 409

    # Clearing the stale user override via null is permitted.
    cleared = asyncio.run(
        update_feature_flag_settings(
            {"unified_exec": None},
            settings_file=settings_file,
            config_change_hook=_allow_hook,
        )
    )
    assert "unified_exec" not in cleared["overrides"]
    assert cleared["effective"]["unified_exec"] == {"enabled": True}
    assert "unified_exec" not in {flag["name"] for flag in cleared["flags"]}

    # Managed requirement still controls effective unified_exec=False.
    requirements = tmp_path / "requirements.toml"
    requirements.write_text("[features]\nunified_exec = false\n", encoding="utf-8")
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(requirements))
    managed_payload = get_feature_flag_settings()
    assert managed_payload["effective"]["unified_exec"] == {"enabled": False}
    assert "unified_exec" not in {flag["name"] for flag in managed_payload["flags"]}


def test_feature_flag_effective_projection_uses_the_startup_profile_layers(tmp_path, monkeypatch):
    from backend import config_helpers
    from backend.feature_flags import load_feature_flags
    from backend.managed_settings import ManagedSettingsResult
    from backend.services.feature_flag_settings_service import get_feature_flag_settings

    workspace = tmp_path / "profile"
    workspace.mkdir()
    user = workspace / "settings.json"
    user.write_text(json.dumps({"features": {"global_search": True}}), encoding="utf-8")
    (workspace / "audit.config.toml").write_text("[features]\nglobal_search = false\n", encoding="utf-8")
    monkeypatch.delenv("MINICODE_FEATURE_GLOBAL_SEARCH", raising=False)
    monkeypatch.setenv("MINICODE_PROFILE", "audit")
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(workspace / "absent-system.toml"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(workspace / "absent-requirements.toml"))
    monkeypatch.setattr(config_helpers, "STATE_ROOT", workspace)
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", user)
    monkeypatch.setattr("backend.config.SETTINGS_FILE", user, raising=False)
    monkeypatch.setattr("backend.workspace.state.get_explicit_active_workspace_root", lambda: None)
    monkeypatch.setattr("backend.managed_settings.load_minicode_managed_settings",
        lambda *args, **kwargs: ManagedSettingsResult({}))
    stack = config_helpers.load_config_layer_stack()
    runtime_flags = load_feature_flags(stack.effective_config(),
        managed_requirements=stack.requirements.feature_requirements)
    assert runtime_flags.enabled("global_search") is False
    settings = get_feature_flag_settings()
    assert settings["effective"]["global_search"]["enabled"] is False
    row = next(row for row in settings["flags"] if row["name"] == "global_search")
    assert row["enabled"] is False
