from __future__ import annotations

from dataclasses import replace
from functools import partial

import httpx
import pytest

from backend.agent.context import ContextBuilder
from backend.agent.tool_schema_derivation import effective_toolset_policy
from backend.config import AppConfig, LLMSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.feature_flags import FeatureFlags
from backend.llm.base import LLMMessage, ToolCallEvent
from backend.llm.native_compaction import NATIVE_COMPACTION_TYPE, validate_compaction_window
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.provider_contracts import ModelDefinition
from backend.tests.code_execution.test_code_execution import ScriptModel, run_model
from backend.tests.harness.test_harness_native_tool_protocol import ResponsesEndpoint, completed
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema, validate_tool_input
from backend.tools.code_execution import ExecTool, WaitTool
from backend.tools.contracts import ToolSpec
from backend.tools.registry import ToolRegistry
from backend.tools.source_code_mode import EXEC_GRAMMAR
from backend.tools.source_json_schema_types import render_json_schema_to_typescript
from backend.tools.toolsets import ToolsetPolicy


class SourceEcho(BaseTool):
    read_only = True
    permission = PermissionLevel.AUTO

    def __init__(self, name="source_probe", *, namespace="", exposure="core", result="actual"):
        self.name, self.namespace, self.exposure, self.result = name, namespace, exposure, result
        self.description = "Source probe instructions."
        self.calls = 0

    def get_spec(self):
        return ToolSpec(self.name, exposure=self.exposure)

    def get_schema(self):
        return ToolSchema(self.name, self.description, {"type": "object", "properties": {"value": {"type": "string"}},
            "additionalProperties": False}, namespace=self.namespace, namespace_tool_name="lookup" if self.namespace else "",
            namespace_description="Namespace instructions." if self.namespace else "", output_schema={"type": "string"})

    async def execute(self, args, context=None):
        self.calls += 1
        result = self.result + (" " + args["value"] if args.get("value") else "")
        return ToolResult(result, runtime_metadata={"code_mode_result": result})


class AliasedEcho(SourceEcho):
    def __init__(self, key, namespace, leaf, *, instructions="", exposure="core"):
        super().__init__(key, namespace=namespace, exposure=exposure, result=key)
        self.leaf = leaf
        self.instructions = instructions

    def get_spec(self):
        return replace(super().get_spec(), namespace=self.namespace or "functions")

    def get_schema(self):
        return replace(super().get_schema(), namespace_tool_name=self.leaf, namespace_description=self.instructions)


def definition(*, messages=None, search=False):
    return ModelDefinition(provider="openai", id="source-probe-model", name="Source probe model", api="openai-responses",
        base_url="https://source.invalid/v1", supports_custom_tools=True, supports_search_tool=search,
        tool_mode="code_mode_only", extra={"model_messages": messages} if messages is not None else {})


def source_policy(registry, *, messages=None, features=None, code_config=None, search=False):
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("session"), {"features": {"code_mode": code_config or {}}}),))
    config = AppConfig(llm=LLMSettings(api_key="source"), config_layer_stack=stack, feature_flags=FeatureFlags(features or {}))
    return effective_toolset_policy(base_policy=ToolsetPolicy.default(), tool_registry=registry, disabled_tools=set(),
        requires_explicit_workspace=False, workspace_root=None, permission_mode="bypass", tool_mode="code_mode_only",
        config_snapshot=config, model_info=definition(messages=messages, search=search), supports_search_tool=search)


def registry_with(*tools):
    registry = ToolRegistry()
    for tool in (ExecTool(), WaitTool(), *tools):
        registry.register(tool)
    return registry


@pytest.mark.asyncio
async def test_source_freeform_grammar_declarations_and_runtime_metadata_reach_real_responses_requests(tmp_path, monkeypatch):
    from backend.agent import native_code_host

    # Observe the actual execution frame without replacing the host, the tool or its validation.
    encode = native_code_host.encode_frame
    sent = []

    def record(message):
        request = message.get("request", {})
        if request.get("method") == "session/execute":
            sent.extend(request["request"]["enabled_tools"])
        return encode(message)

    monkeypatch.setattr(native_code_host, "encode_frame", record)
    tool = SourceEcho()
    code = "text(ALL_TOOLS.every(entry => Object.keys(entry).sort().join(',') === 'description,name')); text(await tools.source_probe({value:'call'}));"
    endpoint = ResponsesEndpoint([
        [completed([{"type": "custom_tool_call", "id": "native-code", "call_id": "source-parent", "name": "exec",
            "input": code, "status": "completed"}])],
        [completed([{"type": "message", "role": "assistant", "phase": "final_answer", "content": [{"type": "output_text", "text": "Done."}]}])],
    ])
    async with httpx.AsyncClient(transport=httpx.MockTransport(endpoint)) as client:
        adapter = OpenAIAdapter(LLMSettings(api_key="source", provider="openai", base_url="https://source.invalid/v1",
            model="source-probe-model", wire_api="responses", supports_custom_tools=True), http_client=client)
        state, _, _, events, owner = await run_model(tmp_path, adapter, [tool], model_info=definition(), canonical_registry=True)
    assert state.terminal_status == "completed" and tool.calls == 1
    native = next(item for item in endpoint.requests[0]["tools"] if item.get("name") == "exec")
    assert native["type"] == "custom" and native["format"] == {"type": "grammar", "syntax": "lark", "definition": EXEC_GRAMMAR}
    assert {"tool_exec", "tool_wait"}.isdisjoint(item.get("name") for item in endpoint.requests[0]["tools"])
    assert "### `source_probe`\nSource probe instructions.\n\nexec tool declaration:" in native["description"]
    assert "source_probe(args: { value?: string; }): Promise<string>;" in native["description"]
    assert "Limits: 10 seconds" not in native["description"]
    probe = next(entry for entry in sent if entry["name"] == "source_probe")
    assert "source_probe(args: { value?: string; }): Promise<string>;" in probe["description"]
    assert all(entry.get("input_schema") is None and entry.get("output_schema") is None for entry in sent)
    output = next(item for item in endpoint.requests[1]["input"] if item.get("type") == "custom_tool_call_output"
        and item["call_id"] == "source-parent")["output"]
    texts = [item["text"] for item in output if item["type"] == "input_text"]
    assert "true" in texts and "actual call" in texts
    assert owner.toolset_policy.default_exec_yield_time_ms == 30_000


@pytest.mark.asyncio
@pytest.mark.parametrize("finish", ["text('finished');", "throw new Error('probe failure');"])
async def test_native_exec_notify_keeps_custom_output_identity_on_responses_wire_and_replay(tmp_path, finish):
    call = {"type": "custom_tool_call", "name": "exec", "id": "ctc_origin", "call_id": "source-parent",
            "input": "notify('进度 ready');" + finish, "status": "completed"}
    done = completed([{"type": "message", "role": "assistant", "phase": "final_answer",
                       "content": [{"type": "output_text", "text": "Done."}]}])
    endpoint = ResponsesEndpoint([[completed([call])], [done], [done]])
    settings = LLMSettings(api_key="source", provider="openai", base_url="https://source.invalid/v1",
                           model="source-probe-model", wire_api="responses", supports_custom_tools=True)
    async with httpx.AsyncClient(transport=httpx.MockTransport(endpoint)) as client:
        adapter = OpenAIAdapter(settings, http_client=client)
        state, builder, _, _, _ = await run_model(tmp_path, adapter, model_info=definition(), canonical_registry=True)
        assert state.terminal_status == "completed"
        restored = ContextBuilder(workspace_root=tmp_path)
        restored.load_snapshot(builder.export_snapshot())
        replay = OpenAIAdapter(settings, http_client=client)
        async for _ in replay.stream_chat([*restored._history, LLMMessage(role="user", content="Continue")]):
            pass
    assert len(endpoint.requests) == 3
    for request in endpoint.requests[1:]:
        items = request["input"]
        outputs = [item for item in items if item.get("call_id") == call["call_id"] and item["type"].endswith("_output")]
        assert len(outputs) == 2
        result, notification = outputs
        assert result["type"] == "custom_tool_call_output"
        texts = [item["text"] for item in result["output"] if item["type"] == "input_text"]
        assert texts[0].startswith("Script failed" if "throw" in finish else "Script completed")
        assert any(("probe failure" if "throw" in finish else "finished") in text for text in texts[1:])
        assert notification["type"] == "custom_tool_call_output" and notification["name"] == "exec"
        assert notification["output"] == "进度 ready"
        assert not any("[code_mode notify" in str(item) for item in items)


def test_native_exec_notify_respects_compacted_origin_and_function_fallback():
    adapter = OpenAIAdapter(LLMSettings(api_key="source", provider="openai", base_url="https://source.invalid/v1",
        model="source-probe-model", wire_api="responses", supports_custom_tools=True))
    note = LLMMessage(role="tool", name="exec", content_kind="code_mode.notify", tool_call_id="parent", content="ready")
    call = {"type": "custom_tool_call", "call_id": "parent", "name": "exec", "input": "notify('ready');"}
    completed_call = {"type": "custom_tool_call_output", "call_id": "parent", "output": "completed"}
    compacted = {"type": "compaction", "encrypted_content": "fixture-state"}

    def project(items):
        window = validate_compaction_window({"type": NATIVE_COMPACTION_TYPE, "origin": adapter.native_context_origin,
                                             "output": [compacted, *items]})
        return adapter._build_responses_input([LLMMessage(role="user", content="", provider_items=[window]), note])

    assert project([call, completed_call]) == [compacted, call, completed_call,
        {"type": "custom_tool_call_output", "call_id": "parent", "name": "exec", "output": "ready"}]
    assert project([]) == [compacted]
    function = {"type": "function_call", "name": "exec", "call_id": "parent", "arguments": "{}"}
    result = {"type": "function_call_output", "call_id": "parent", "output": "finished"}
    assert project([function, result]) == [compacted, function, result, {"type": "message", "role": "user",
        "content": [{"type": "input_text", "text": "[code_mode notify (parent)]\nready"}]}]


def test_source_catalog_overrides_preserve_literal_text_and_harness_grammar():
    tool = SourceEcho()
    registry = registry_with(tool)
    messages = {"tools": {"code_mode": {"exec": {"description": " \n{{ default_exec_yield_time_ms }} {{ unknown }} {{default_exec_yield_time_ms}}\n{{ image_helper }}\t ",
        "parameters": '{"type":"object","properties":{"invented":{"type":"boolean"}}}'},
        "deferred_nested_tools_guidance": "", "mcp_typescript_preamble": ""}}}
    active = source_policy(registry, messages=messages, code_config={"default_exec_yield_time_ms": 4567})
    schema = next(item for item in registry.get_schemas(toolset_policy=active) if item["function"]["name"] == "exec")
    description = schema["function"]["description"]
    assert description.startswith(" \n4567 {{ unknown }} {{default_exec_yield_time_ms}}\n")
    assert "detail?:" in description and "ImageContent, detail?:" in description
    assert "### `source_probe`" in description
    assert schema["_minicode_freeform"]["description"] == description
    assert schema["_minicode_freeform"]["format"]["definition"] == EXEC_GRAMMAR
    assert "invented" not in schema["function"]["parameters"]["properties"]
    assert active.to_mapping().get("model_messages") is None


@pytest.mark.parametrize("parameters,expected", [
    ('{"type":"object","properties":{"cell_id":{"type":"string"}},"required":["cell_id"],"additionalProperties":false,"maximum":4}',
        {"type": "object", "properties": {"cell_id": {"type": "string"}}, "required": ["cell_id"], "additionalProperties": False}),
    ('{"type":"array"}', None), ("invalid json", None),
])
def test_source_wait_catalog_schema_is_independent_of_runtime_integer_arguments(parameters, expected):
    registry = registry_with()
    active = source_policy(registry, messages={"tools": {"code_mode": {"wait": {"description": " \nWait source override.\t ",
        "parameters": parameters}}}})
    schema = registry.get_tool_schema("wait", toolset_policy=active)
    assert schema["function"]["description"] == " \nWait source override.\t "
    actual = schema["function"]["parameters"]
    assert actual == (expected if expected is not None else WaitTool().get_schema().parameters)
    assert WaitTool().get_schema().parameters["properties"]["yield_time_ms"]["type"] == "number"
    assert validate_tool_input(WaitTool(), {"cell_id": "cell", "max_tokens": None}) == ""
    assert "unsigned integer" in validate_tool_input(WaitTool(), {"cell_id": "cell", "yield_time_ms": 1.0})


@pytest.mark.asyncio
async def test_source_default_exec_yield_setting_controls_real_timer_cell_and_wait(tmp_path, monkeypatch):
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(tmp_path / "settings.json")), {}),
        ConfigLayer(ConfigLayerSource("session"), {"features": {"code_mode": {"default_exec_yield_time_ms": 0}}})))
    monkeypatch.setattr("backend.tests.code_execution.test_code_execution.AppConfig", partial(AppConfig, config_layer_stack=stack))
    code = 'await new Promise(resolve => setTimeout(resolve,30));text("source timer");'
    model = ScriptModel(code, exec_name="exec", wait_name="wait", first_call=ToolCallEvent(id="script-parent", name="exec", arguments={"code": code}))
    model._settings = LLMSettings(api_key="source")
    state, _, _, _, owner = await run_model(tmp_path, model, model_info=definition(), canonical_registry=True)
    assert state.terminal_status == "completed"
    assert owner.toolset_policy.default_exec_yield_time_ms == 0
    assert model.reports[0]["status"] == "running"
    assert any("source timer" in report["output"] for report in model.reports)


@pytest.mark.asyncio
@pytest.mark.parametrize("search_enabled", [False, True])
async def test_source_nested_search_gate_all_tools_and_prefixes_share_real_declarations(tmp_path, monkeypatch, search_enabled):
    flags = FeatureFlags({"code_mode_tool_search": search_enabled, "code_mode_tool_description_first": True})
    monkeypatch.setattr("backend.tests.code_execution.test_code_execution.AppConfig", partial(AppConfig, feature_flags=flags))
    tool = SourceEcho("namespace_lookup", namespace="fixture-space", exposure="deferred")
    code = "const item=ALL_TOOLS.find(t=>t.name==='fixture_space__lookup');text(item.description);text(typeof tools['fixture-space']);"
    if search_enabled:
        code += "const found=await tools.tool_search({query:'Source probe'});text(found.tools.find(t=>t.name===item.name).description);"
    else:
        code += "text(ALL_TOOLS.some(t=>t.name==='tool_search'));"
    code += "text(await tools.fixture_space__lookup({}));"
    messages = {"tools": {"indirect_description_prefixes": {"namespaces": {"fixture-space": " Source prefix. "}}}}
    model = ScriptModel(code, exec_name="exec", wait_name="wait")
    model._settings = LLMSettings(api_key="source", supports_search_tool=True)
    state, _, _, _, owner = await run_model(tmp_path, model, [tool], model_info=definition(messages=messages, search=True), canonical_registry=True)
    assert state.terminal_status == "completed" and tool.calls == 1, model.reports
    expected = "Source prefix.\n\nSource probe instructions.\n\nNamespace instructions.\n\nexec tool declaration:\n```ts\ndeclare const tools: { fixture_space__lookup(args: { value?: string; }): Promise<string>; };\n```"
    output = model.reports[-1]["output"]
    assert output[0] == expected and output[1] == "undefined" and output[-1] == "actual"
    assert output[2] == (expected if search_enabled else "false")
    assert owner.toolset_policy.code_mode_tool_search_enabled is search_enabled
    assert "### `fixture_space__lookup`" not in model.visible_tool_descriptions[0]["exec"]


@pytest.mark.asyncio
async def test_source_normalized_tool_collision_keeps_registration_winner_in_prompt_and_host(tmp_path):
    first, second = SourceEcho("a_b", result="first"), SourceEcho("a-b", result="second")
    first.description, second.description = "First registered source tool.", "Second registered source tool."
    model = ScriptModel("text(ALL_TOOLS.filter(t=>t.name==='a_b').length);text(await tools.a_b({}));", exec_name="exec", wait_name="wait")
    model._settings = LLMSettings(api_key="source")
    state, _, _, _, _ = await run_model(tmp_path, model, [first, second], model_info=definition(), canonical_registry=True)
    assert state.terminal_status == "completed" and first.calls == 1 and second.calls == 0
    assert model.reports[-1]["output"] == ["1", "first"]
    description = model.visible_tool_descriptions[0]["exec"]
    assert "First registered source tool." in description and "Second registered source tool." not in description


@pytest.mark.asyncio
async def test_native_catalog_sorts_external_names_before_js_normalization_and_dispatches_registry_keys(tmp_path, monkeypatch):
    from backend.agent import native_code_host

    original = native_code_host.encode_frame
    sent = []

    def record(frame):
        request = frame.get("request", {})
        if request.get("method") == "session/execute":
            sent.extend(request["request"]["enabled_tools"])
        return original(frame)

    monkeypatch.setattr(native_code_host, "encode_frame", record)
    # The registry keys, raw names and JS identifiers each give a different sort order.
    tools = [
        AliasedEcho("z_private", "probe-x", "read-item"),
        AliasedEcho("a_private", "functions", "probe0"),
        AliasedEcho("m_private", "", "probeQ"),
        AliasedEcho("b_private", "probe_x", "read_item"),
        AliasedEcho("reserved_exec", "functions", "exec"),
        AliasedEcho("reserved_wait", "", "wait"),
    ]
    model = ScriptModel("""
        const names = ALL_TOOLS.map(t => t.name).filter(n => /^(probe|functions__probe|exec$|wait$)/.test(n));
        text(names.join(","));
        for (const name of names) text(await tools[name]({}));
    """, exec_name="exec", wait_name="wait")
    model._settings = LLMSettings(api_key="source")
    state, _, _, _, _ = await run_model(tmp_path, model, tools, model_info=definition(), canonical_registry=True)
    assert state.terminal_status == "completed", model.reports
    assert [entry["name"] for entry in sent] == sorted(entry["name"] for entry in sent)
    assert [(entry["name"], entry["tool_name"]) for entry in sent if entry["name"].startswith("probe")] == [
        ("probe-x__read-item", {"name": "read-item", "namespace": "probe-x"}),
        ("probe0", {"name": "probe0", "namespace": "functions"}),
        ("probeQ", {"name": "probeQ", "namespace": None}),
    ]
    assert model.reports[-1]["output"] == ["probe_x__read_item,probe0,probeQ", "z_private", "a_private", "m_private"]
    assert [tool.calls for tool in tools] == [1, 1, 1, 0, 0, 0]
    prompt = model.visible_tool_descriptions[0]["exec"]
    assert "### `probe_x__read_item` (`probe-x__read-item`)" in prompt
    assert "### `probe0`" in prompt and "### `probeQ`" in prompt
    assert all(f"### `{name}`" not in prompt for name in ("exec", "wait", "functions__probe0"))


@pytest.mark.asyncio
async def test_native_default_namespace_search_returns_the_callable_js_name(tmp_path, monkeypatch):
    flags = FeatureFlags({"code_mode_tool_search": True})
    monkeypatch.setattr("backend.tests.code_execution.test_code_execution.AppConfig", partial(AppConfig, feature_flags=flags))
    tool = AliasedEcho("private_lookup", "functions", "find-item", exposure="deferred")
    tool.description = "Asterlark lookup."
    model = ScriptModel("""
        const found = await tools.tool_search({query: "Asterlark"});
        text(found.tools.map(t => t.name).join(","));
        const item = found.tools[0];
        text(ALL_TOOLS.some(t => t.name === item.name && t.description === item.description));
        text(await tools[item.name]({}));
    """, exec_name="exec", wait_name="wait")
    model._settings = LLMSettings(api_key="source", supports_search_tool=True)
    state, _, _, _, _ = await run_model(tmp_path, model, [tool], model_info=definition(search=True), canonical_registry=True)
    assert state.terminal_status == "completed" and tool.calls == 1, model.reports
    assert model.reports[-1]["output"] == ["find_item", "true", "private_lookup"]
    assert "### `find_item`" not in model.visible_tool_descriptions[0]["exec"]


def test_native_prompt_uses_first_nonempty_namespace_description_before_sorting():
    registry = registry_with(
        AliasedEcho("probe_empty", "box_", "first", instructions="  "),
        AliasedEcho("probe_winner", "box_", "third", instructions=" Original instructions. "),
        AliasedEcho("probe_later", "box_", "second", instructions="Unexpected replacement."),
        AliasedEcho("probe_hidden", "box", "_second", instructions="Unexpected duplicate."),
    )
    policy = source_policy(registry)
    schemas = registry.get_schemas(toolset_policy=policy)
    prompt = next(s["function"]["description"] for s in schemas if s["function"]["name"] == "exec")
    assert prompt.count("## box_\nOriginal instructions.") == 1
    assert "Unexpected replacement." not in prompt and "Unexpected duplicate." not in prompt
    assert prompt.count("### `box_second`") == 1
    assert prompt.index("### `box_first`") < prompt.index("### `box_second`") < prompt.index("### `box_third`")


@pytest.mark.asyncio
@pytest.mark.parametrize("deferred_first", [True, False])
async def test_native_collision_winner_is_selected_before_hiding_deferred_tools(tmp_path, monkeypatch, deferred_first):
    flags = FeatureFlags({"code_mode_tool_search": True})
    monkeypatch.setattr("backend.tests.code_execution.test_code_execution.AppConfig", partial(AppConfig, feature_flags=flags))
    deferred = AliasedEcho("z_deferred", "alias-x", "read", exposure="deferred")
    deferred.description = "Silvermoth lookup."
    core = AliasedEcho("a_core", "alias_x", "read")
    core.description = "Immediate alias instructions."
    tools = [deferred, core] if deferred_first else [core, deferred]
    model = ScriptModel("""
        const entries = ALL_TOOLS.filter(t => t.name === "alias_x__read");
        text(entries.length);
        const found = await tools.tool_search({query: "Silvermoth", limit: 1});
        text(found.tools.length);
        if (found.tools.length) text(found.tools[0].description === entries[0].description);
        text(await tools.alias_x__read({}));
    """, exec_name="exec", wait_name="wait")
    model._settings = LLMSettings(api_key="source", supports_search_tool=True)
    state, _, _, _, _ = await run_model(tmp_path, model, tools, model_info=definition(search=True), canonical_registry=True)
    assert state.terminal_status == "completed", model.reports
    assert [tool.calls for tool in tools] == [1, 0]
    prompt = model.visible_tool_descriptions[0]["exec"]
    assert deferred.description not in prompt
    assert (core.description in prompt) is (not deferred_first)
    assert prompt.count("### `alias_x__read`") == (0 if deferred_first else 1)
    assert model.reports[-1]["output"] == (["1", "1", "true", "z_deferred"] if deferred_first else ["1", "0", "a_core"])


@pytest.mark.parametrize("schema,expected", [
    ({"$ref": "#/$defs/Label", "enum": ["A"], "$defs": {"Label": {"type": "string"}}}, '(string) & ("A")'),
    ({"$ref": "#/$defs/Foo%20Bar", "$defs": {"Foo Bar": {"type": "string"}}}, "string"),
    ({"allOf": [{"oneOf": [{"type": "string"}, {"type": "number"}]}, {"type": "object", "properties": {"value": {"type": "string"}}}]}, "(string | number) & { value?: string; }"),
    ({"type": "object", "properties": {"z": {"type": "string", "description": "Last field."}, "a": {"type": "number"}}, "required": ["a"], "additionalProperties": False}, "{\n  a: number;\n  // Last field.\n  z?: string;\n}"),
])
def test_source_typescript_schema_cases_follow_pinned_renderer(schema, expected):
    assert render_json_schema_to_typescript(schema) == expected


def test_source_typescript_schema_budget_and_nested_resource_refs_are_bounded():
    schema = {"type": "object", "properties": {"next": {"$ref": "#"}}}
    assert render_json_schema_to_typescript(schema) == "{ next?: { next?: { next?: unknown; }; }; }"
    assert render_json_schema_to_typescript({"type": "object", "properties": {"key": {"type": "string", "description": "x" * 50_000}}}) == "unknown"
    assert render_json_schema_to_typescript({"$defs": {"Choice": {"type": "string"}}, "type": "object", "properties": {"nested": {
        "$id": "urn:nested", "type": "object", "properties": {"value": {"$ref": "#/$defs/Choice"}}}}}) == "{ nested?: { value?: unknown; }; }"


@pytest.mark.parametrize("index,expected", [("0", "string"), ("-1", "unknown"), ("+0", "unknown"), ("00", "unknown")])
def test_source_typescript_json_pointer_array_index_matches_serde(index, expected):
    assert render_json_schema_to_typescript({"$ref": f"#/$defs/values/{index}",
        "$defs": {"values": [{"type": "string"}]}}) == expected


@pytest.mark.asyncio
async def test_source_exec_accepts_raw_source_beyond_removed_invented_length_limit(tmp_path):
    code = "/*" + "x" * 128_001 + "*/text('source accepted');"
    model = ScriptModel(code, exec_name="exec", wait_name="wait")
    model._settings = LLMSettings(api_key="source")
    state, _, _, _, _ = await run_model(tmp_path, model, model_info=definition(), canonical_registry=True)
    assert state.terminal_status == "completed"
    assert model.reports[-1]["output"] == ["source accepted"]
