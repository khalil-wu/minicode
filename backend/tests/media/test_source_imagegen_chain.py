from __future__ import annotations

import base64
import hashlib
import json
from dataclasses import replace
from types import SimpleNamespace

import pytest
import httpx

from backend.agent.context import ContextBuilder
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.run_context import RunContext
from backend.agent.tool_execution import _authorize_final_tool_request, _bind_final_tool_request, run_tool_with_timeout, toolset_policy_guard_reason
from backend.agent.tool_schema_derivation import effective_toolset_policy
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings
from backend.feature_flags import FeatureFlags
from backend.llm.base import ToolCallEvent
from backend.llm.model_runtime import ModelRuntime
from backend.llm.provider_contracts import ModelDefinition
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.sandbox import SandboxPolicy
from backend.services.tool_registry_factory import build_tool_registry
from backend.tests.media.test_imagegen_skill_chain import image_api, png
from backend.tests.models.test_model_runtime import _FakeAuthStorage
from backend.tools.native_image_generation import image_generation_available
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy
from backend.version import __version__


def source_snapshot(*, url="https://source.invalid/v1", actor=True, vision=True, feature=True, animation=False, provider="custom", runtime=None):
    config = AppConfig(llm=LLMSettings(api_key="active-key", provider=provider, model="source-coding-model",
        base_url=url, wire_api="responses", proxy_mode="direct",
        default_headers=(("x-openai-actor-authorization", "source-actor"),) if actor else (),
        image_model="invented-model", image_size="1024x1024", image_quality="high"),
        feature_flags=FeatureFlags({"image_generation": feature, "image_generation_animation": animation}))
    definition = ModelDefinition(provider=provider, id=config.llm.model, name="Source coding model", api="openai-responses",
        base_url=url, input=("text", "image") if vision else ("text",))
    return ModelExecutionSnapshot(config=config, llm=SimpleNamespace(), provider=provider, model=definition.id,
        model_info=definition, model_runtime=runtime)


def policy(registry, snapshot, mode="direct"):
    return effective_toolset_policy(base_policy=ToolsetPolicy.default(), tool_registry=registry,
        disabled_tools=set(), requires_explicit_workspace=False, workspace_root=None,
        permission_mode="bypass", model_execution=snapshot, tool_mode=mode)


@pytest.mark.parametrize("mode", ["direct", "code_mode", "code_mode_only"])
@pytest.mark.parametrize("actor,vision,feature,provider,enabled", [
    (True, True, True, "custom", True), (False, True, True, "custom", False),
    (True, False, True, "custom", False), (True, True, False, "custom", False),
    (True, True, True, "gcp", False), (False, True, True, "openai", False),
])
def test_source_imagegen_gate_is_shared_by_real_factory_schema_and_execution_guard(tmp_path, mode,
        actor, vision, feature, provider, enabled):
    snapshot = source_snapshot(actor=actor, vision=vision, feature=feature, provider=provider)
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=snapshot.config,
        workspace_root=tmp_path, mcp_manager=None)
    if not feature:
        assert registry.get_tool("generate_image") is None
        return
    active = policy(registry, snapshot, mode)
    view = registry.get_schema_view("generate_image", toolset_policy=active)
    assert view.schema_available is enabled
    assert view.code_mode_available is (enabled and mode != "direct")
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"),
        tool_registry=registry, metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: active})
    reason = toolset_policy_guard_reason(ToolCallEvent(id="gate", name="generate_image", arguments={"prompt": "source"}), registry, context)
    assert bool(reason) is (not enabled)


@pytest.mark.parametrize("animation", [False, True])
def test_model_schema_is_source_imagegen_args_and_default_namespace_without_legacy_api_parameters(tmp_path, animation):
    snapshot = source_snapshot(animation=animation)
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=snapshot.config,
        workspace_root=tmp_path, mcp_manager=None)
    schema = registry.get_tool_schema("generate_image", toolset_policy=policy(registry, snapshot))
    properties = schema["function"]["parameters"]["properties"]
    assert set(properties) == {"prompt", "transparent_background", "referenced_image_paths", "num_last_images_to_include", *({"gif"} if animation else set())}
    assert schema["_minicode_namespace"] == {"name": "image_gen", "tool_name": "imagegen", "description": "Tools in the image_gen namespace."}
    assert "tool_exec" not in schema["function"]["description"]
    assert "referenced_image_paths" in schema["function"]["description"]
    assert ("GIF" in schema["function"]["description"]) is animation


@pytest.mark.parametrize("plan,auth_mode,requires,backend,enabled", [
    ("plus", "chatgpt", True, True, True), ("free", "chatgpt", True, True, False),
    ("plus", "chatgpt", False, True, False), ("plus", "chatgpt", True, False, False),
    ("plus", "api_key", True, True, False),
])
def test_real_model_runtime_auth_storage_drives_chatgpt_backend_and_free_account_gate(plan, auth_mode, requires, backend, enabled):
    storage = _FakeAuthStorage()
    storage.set("owned", {"type": "oauth", "auth_mode": auth_mode, "account_plan_type": plan})
    runtime = ModelRuntime(provider_configs={"owned": {"api": "openai-responses", "requires_openai_auth": requires,
        "supports_codex_backend_routes": backend, "base_url": "https://source.invalid/backend-api/codex",
        "models": [{"id": "source-coding-model", "input": ["text", "image"]}]}})
    runtime._auth_storage = storage
    snapshot = source_snapshot(actor=False, provider="owned", runtime=runtime)
    assert image_generation_available(snapshot.config, snapshot.model_info, runtime, "owned") is enabled


def test_idle_policy_uses_real_runtime_auth_without_an_active_model_execution(tmp_path):
    storage = _FakeAuthStorage()
    storage.set("owned", {"type": "oauth", "auth_mode": "chatgpt", "account_plan_type": "plus"})
    runtime = ModelRuntime(provider_configs={"owned": {"api": "openai-responses", "requires_openai_auth": True,
        "supports_codex_backend_routes": True, "models": [{"id": "source-coding-model", "input": ["text", "image"]}]}})
    runtime._auth_storage = storage
    snapshot = source_snapshot(actor=False, provider="owned", runtime=runtime)
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=snapshot.config,
        workspace_root=tmp_path, mcp_manager=None)
    active = effective_toolset_policy(base_policy=ToolsetPolicy.default(), tool_registry=registry,
        disabled_tools=set(), requires_explicit_workspace=False, workspace_root=tmp_path, permission_mode="bypass",
        config_snapshot=snapshot.config, model_info=snapshot.model_info, model_runtime=runtime)
    assert registry.get_schema_view("generate_image", toolset_policy=active).schema_available


def context_for(tmp_path, snapshot, registry, active):
    owner = RunContext(model_execution=snapshot, active_tool_registry=registry, toolset_policy=active,
        context_builder=ContextBuilder())
    return ToolExecutionContext(permission=PermissionContext(mode="bypass", workspace_root=tmp_path),
        workspace_root=tmp_path, conversation_id="source-image", tool_call_id="source-generation", turn_id="source-turn",
        sandbox_policy=SandboxPolicy.bypass(), model_execution=snapshot, run_context=owner, tool_registry=registry,
        permission_checker=PermissionChecker(snapshot.config.permissions, tmp_path),
        metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: active, "_source_responses_metadata": {"turn_id": "source-turn", "request_kind": "turn"}})


@pytest.mark.asyncio
@pytest.mark.parametrize("edit", [False, True])
@pytest.mark.parametrize("targeted", [False, True])
async def test_real_authorized_source_imagegen_posts_fixed_json_request_and_current_provider_identity(image_api, tmp_path, edit, targeted):
    host, requests, encoded = image_api
    snapshot = source_snapshot(url=host + "/v1")
    settings = replace(snapshot.config.llm, responses_api_metadata=(("origin", "configured"),
        ("misalignment_override", "invalid"), ("model", "configured-model"), ("reasoning_effort", "configured-level")))
    snapshot = replace(snapshot, config=replace(snapshot.config, llm=settings), thinking_level="high")
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=snapshot.config,
        workspace_root=tmp_path, mcp_manager=None)
    active = policy(registry, snapshot)
    context = context_for(tmp_path, snapshot, registry, active)
    override = '{"review_target":null}' if targeted else '{"timestamp":1750000000}'
    source = context.metadata["_source_responses_metadata"]
    source.update(origin="client", display_name="Image test 🚀", misalignment_override=override,
        agent_name="/root", root_turn_id="root", parent_turn_id="prior", history_initialization="new",
        tool_namespaces_info={"private": {}}, request_kind="turn", codex_version="client", model="client",
        user_input_requested_during_turn="spoofed", mcp_attribution={"private": True})
    original = dict(source)
    arguments = {"prompt": "a source purple square", "transparent_background": edit}
    if edit:
        path = tmp_path / "reference.png"
        path.write_bytes(png("red"))
        arguments["referenced_image_paths"] = [str(path)]
    call = ToolCallEvent(id=context.tool_call_id, name="generate_image", arguments=arguments)
    authorization = await _authorize_final_tool_request(call, tool_registry=registry,
        permission_checker=context.permission_checker, permission_context=context.permission, tool_ctx=context)
    assert not authorization.error and authorization.permission_decision.decision == "allow"
    _bind_final_tool_request(call, authorization.request)
    result = await run_tool_with_timeout(call, registry, context)
    assert not result.is_error, result.content
    assert result.runtime_metadata["code_mode_result"]["image_url"] == "data:image/png;base64," + encoded
    assert len(requests) == 1
    path, headers, raw = requests[0]
    assert path == "/v1/images/" + ("edits" if edit else "generations")
    assert headers["Authorization"] == "Bearer active-key"
    assert headers["x-openai-actor-authorization"] == "source-actor"
    assert headers["x-codex-image-turn-id"] == "source-turn"
    # Extension calls have no Responses request_kind or private dispatch inventory.
    assert headers["x-codex-turn-metadata"].isascii()
    assert json.loads(headers["x-codex-turn-metadata"]) == {"turn_id": "source-turn", "origin": "configured",
        "display_name": "Image test 🚀", "model": snapshot.model, "reasoning_effort": "high", "codex_version": __version__,
        **({} if targeted else {"misalignment_override": override})}
    assert context.metadata["_source_responses_metadata"] == original
    payload = json.loads(raw)
    assert payload == {"prompt": arguments["prompt"], "model": "gpt-image-2", "size": "auto", "quality": "auto",
        "background": "transparent" if edit else "opaque", **({"images": [{"image_url": "data:image/png;base64," +
            base64.b64encode((tmp_path / "reference.png").read_bytes()).decode()}]} if edit else {})}
    if edit:
        assert result.runtime_metadata["image_generation"]["inputImages"] == [{"path": str(tmp_path / "reference.png"),
            "sha256": hashlib.sha256((tmp_path / "reference.png").read_bytes()).hexdigest()}]


@pytest.mark.asyncio
async def test_source_reference_cap_and_gif_flag_reject_before_provider_dispatch(image_api, tmp_path):
    host, requests, _ = image_api
    snapshot = source_snapshot(url=host + "/v1")
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=snapshot.config,
        workspace_root=tmp_path, mcp_manager=None)
    context = context_for(tmp_path, snapshot, registry, policy(registry, snapshot))
    tool = registry.get_tool("generate_image")
    too_many = await tool.execute({"prompt": "edit", "referenced_image_paths": [str(tmp_path / "missing.png")] * 6}, context)
    gif = await tool.execute({"prompt": "animate", "gif": {}}, context)
    assert too_many.is_error and "at most 5 paths" in too_many.content
    assert gif.is_error and "GIF output is unavailable" in gif.content
    assert requests == []


@pytest.mark.asyncio
@pytest.mark.parametrize("scenario,background,expected_background", [
    ("completed", "transparent", True), ("completed", "opaque", False), ("completed", None, None),
    ("failed", None, None), ("empty", None, None),
    ("malformed", None, None), ("truncated", None, None), ("invalid-base64", None, None),
])
async def test_source_response_consumes_first_image_and_retains_request_id_on_all_paths(monkeypatch, tmp_path,
        scenario, background, expected_background):
    requests = []
    first = base64.b64encode(png("purple")).decode()
    second = base64.b64encode(png("red")).decode()

    async def serve(request):
        requests.append(json.loads(request.content))
        body = {"created": 1, "data": [{"b64_json": first, "generation_id": "generation-one"},
            {"b64_json": second, "generation_id": "generation-two"}]}
        if background is not None:
            body["background"] = background
        if scenario == "failed":
            body = {"error": {"message": "image service unavailable"}}
        elif scenario == "empty":
            body["data"] = []
        elif scenario == "malformed":
            body["data"][0]["b64_json"] = base64.b64encode(b"not an image").decode()
        elif scenario == "truncated":
            body["data"][0]["b64_json"] = base64.b64encode(png("purple")[:24]).decode()
        elif scenario == "invalid-base64":
            body["data"][0]["b64_json"] = "%%%invalid"
        return httpx.Response(503 if scenario == "failed" else 200, json=body,
            headers={"x-codex-imagegen-request-id": "nested-request-one"})

    client = httpx.AsyncClient(transport=httpx.MockTransport(serve))
    monkeypatch.setattr("backend.application_network.application_http_client", lambda *_args, **_kwargs: client)
    snapshot = source_snapshot(animation=True)
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), config=snapshot.config,
        workspace_root=tmp_path, mcp_manager=None)
    context = context_for(tmp_path, snapshot, registry, policy(registry, snapshot))
    prompt = "  source prompt\n"
    result = await registry.get_tool("generate_image").execute({"prompt": prompt, "transparent_background": True,
        "gif": {"frame_count": 3, "frame_duration_ms": 25, "ignored_by_source_serde": True}}, context)
    assert requests[0]["prompt"] == prompt
    assert requests[0]["output_format"] == "gif"
    assert requests[0]["frame_count"] == 3 and requests[0]["frame_duration_ms"] == 25
    assert "ignored_by_source_serde" not in requests[0]
    metadata = result.runtime_metadata["image_generation"]
    assert metadata["imagegenRequestId"] == "nested-request-one"
    assert metadata["transparentBackground"] is expected_background
    assert result.is_error is (scenario != "completed")
    if scenario in {"malformed", "truncated", "invalid-base64"}:
        assert "invalid image data" in result.content
        assert not result.images and metadata["savedPath"] is None
        assert metadata["generationId"] is None and not metadata["result"]
        assert not list(tmp_path.rglob("*.png"))
    if scenario == "completed":
        assert result.images == [{"data": first, "media_type": "image/png"}]
        assert metadata["generationId"] == "generation-one"
        assert metadata["revisedPrompt"] == prompt
        assert result.runtime_metadata["code_mode_result"]["image_url"] == "data:image/png;base64," + first
