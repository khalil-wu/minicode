"""Codex 37103d7f persistent_mode_tests.rs and core/tests/suite/step_settings.rs."""
from dataclasses import replace
import hashlib
import json
from pathlib import Path

import pytest

from backend.agent.context import ContextBuilder, clone_context_builder
from backend.agent.state import AgentState
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.tests.test_app_server_model_admission_request_chain import _native_thread_endpoint
from backend.tests.test_app_server_prompt_and_shell_lifecycle import _RpcHarness
from backend.tests.test_native_exec_policy_chain import setup


REMOVAL = "The previously provided persistent-mode instructions no longer apply."
REPLACEMENT = "These persistent-mode instructions replace all previously provided persistent-mode instructions.\n\n"


def _block(body):
    return f"<persistent_mode>\n{body}\n</persistent_mode>"


def _wire_instructions(body):
    return [part["text"] for item in body["input"] if item.get("role") == "developer"
            for part in item["content"] if part["text"].startswith("<persistent_mode>")]


@pytest.mark.asyncio
@pytest.mark.parametrize("first_enabled", [True, False])
async def test_native_effort_transitions_restart_and_local_compaction(tmp_path, monkeypatch, first_enabled):
    """The active selection survives resume even though the provider sees disabled."""
    template = (Path(__file__).parents[1] / "agent/codex_prompt_resources/persistent_mode.md").read_bytes()
    assert hashlib.sha256(template).hexdigest() == "03ff9da48abb85425514c42dad1b742312bc7e2d978d2941e9d2fd90560c2a27"
    initial = _block(template.decode().strip().replace("{{ approval_request_channel }}", ""))
    removed = _block(REMOVAL)
    active = {"instructions": "1c890127903465a38925d76be989092731fbc4c5"}
    before = [("persistent", [initial]), (None, [initial])]
    if not first_enabled:
        before.insert(0, ("low", []))
    after = [(None, [initial]), ("medium", [initial, removed]), (None, [initial, removed])]
    repeated = [initial, removed, initial]
    restored = [(None, [initial, removed]), ("persistent", repeated), ("compact", repeated),
                (None, [initial]), ("high", [initial, removed])]
    tid = None
    async with _native_thread_endpoint(tmp_path, monkeypatch, "gpt-5.5", "") as (workspace, endpoint):
        for resumed_effort, turns in ((None, before), ("persistent", after), ("medium", restored)):
            repo = ConversationRepository(tmp_path / "repository")
            service = AppServerService(repository=repo, default_workspace=workspace)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                opened = await rpc.rpc(2, "thread/resume" if tid else "thread/start",
                    {"threadId": tid} if tid else {"cwd": str(workspace), "modelProvider": "paired_local"})
                assert opened["reasoningEffort"] == resumed_effort
                tid = opened["thread"]["id"]
                for index, (effort, expected) in enumerate(turns, 3):
                    mark = len(rpc.transport.all_messages)
                    count = len(endpoint.requests)
                    text = f"Question {count}"
                    if effort == "compact":
                        await rpc.rpc(index, "thread/compact/start", {"threadId": tid})
                    else:
                        await rpc.rpc(index, "turn/start", {"threadId": tid, "input": [{"type": "text", "text": text}],
                            **({"effort": effort} if effort else {})})
                    event = await rpc.wait_for_notification("turn/completed", after_index=mark, timeout=20)
                    assert event["params"]["turn"]["status"] == "completed", event
                    assert len(endpoint.requests) == count + 1
                    body = endpoint.requests[-1].body
                    assert _wire_instructions(body) == expected
                    enabled = bool(expected) and expected[-1] == initial
                    assert (body["reasoning"]["effort"] == "disabled") == enabled
                    if count and effort in ("medium", "high", "persistent"):
                        assert body["input"][-2]["role"] == "developer"
                        assert body["input"][-2]["content"] == [{"type": "input_text", "text": expected[-1]}]
                        assert body["input"][-1]["content"][-1]["text"] == text
                    snapshot = repo.get_execution_context(tid).context_snapshot
                    assert snapshot["world_state"]["persistent_mode"] == (active if enabled else {})
            finally:
                await rpc.close()
                await service.shutdown()


@pytest.mark.asyncio
async def test_custom_model_catalog_owns_template_and_approval_channel_across_resume(tmp_path, monkeypatch):
    """core/config/mod.rs::load_catalog_json and StaticModelsManager retain the supplied ModelInfo."""
    from backend.llm.model_runtime_definitions import _native_bundled_model_catalog

    catalog = tmp_path / "catalog.json"
    model = next(row for row in _native_bundled_model_catalog() if row["slug"] == "gpt-5.5")
    model = {**model, "supported_reasoning_levels": [*model["supported_reasoning_levels"],
        {"effort": "persistent", "description": "Persistent"}]}
    tid, expected = None, []
    defaults = f'model_catalog_json = {json.dumps(str(catalog))}\n'
    async with _native_thread_endpoint(tmp_path, monkeypatch, model["slug"], defaults) as (workspace, endpoint):
        for template, tools, update in (
            ("  Ask{{ approval_request_channel }}.\n", ["send_user_message_async"], "Ask via functions.send_user_message_async."),
            (" Updated{{ approval_request_channel }}.\n", ["request_user_input_async"], REPLACEMENT + "Updated."),
            ("", [], REMOVAL),
        ):
            catalog.write_text(json.dumps({"models": [{**model, "experimental_supported_tools": tools,
                "model_messages": {**model["model_messages"], "persistent_instructions": template}}]}))
            service = AppServerService(repository=ConversationRepository(tmp_path / "repository"), default_workspace=workspace)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                opened = await rpc.rpc(2, "thread/resume" if tid else "thread/start",
                    {"threadId": tid} if tid else {"cwd": str(workspace), "modelProvider": "paired_local"})
                assert opened["reasoningEffort"] == ("persistent" if tid else None)
                tid = opened["thread"]["id"]
                expected.append(_block(update))
                for index in (3, 4):
                    mark = len(rpc.transport.all_messages)
                    count = len(endpoint.requests)
                    await rpc.rpc(index, "turn/start", {"threadId": tid, "input": [{"type": "text", "text": f"Turn {count}"}],
                        **({"effort": "persistent"} if not count else {})})
                    event = await rpc.wait_for_notification("turn/completed", after_index=mark, timeout=20)
                    assert event["params"]["turn"]["status"] == "completed", event
                    assert len(endpoint.requests) == count + 1
                    body = endpoint.requests[-1].body
                    assert body["reasoning"]["effort"] == "disabled"
                    assert _wire_instructions(body) == expected
            finally:
                await rpc.close()
                await service.shutdown()


def test_scoped_compact_catalog_keeps_provider_overrides_and_never_lends_prompts_to_prefixes():
    from backend.llm.model_catalog import parse_custom_model_catalog_payload, scoped_custom_model_catalog
    from backend.llm.model_runtime_definitions import _base_model

    def resolve(model="sleep-local", *, declared=None, api="openai-responses"):
        return _base_model("paired_local", model, api=api, base_url="http://127.0.0.1", max_tokens=0,
            settings={"model_metadata": {model: declared}})

    raw = {"slug": "sleep-local", "context_window": 120_000, "supported_reasoning_levels": ["low", "persistent"],
        "model_messages": {"persistent_instructions": "  Ask{{ approval_request_channel }}.\n"},
        "experimental_supported_tools": ["send_user_message_async"]}
    entries = parse_custom_model_catalog_payload({"models": [raw]})
    with scoped_custom_model_catalog(entries):
        exact = resolve(declared={"model_messages": {"instructions_template": "Base"}})
        assert exact.model_messages == {"instructions_template": "Base", **raw["model_messages"]}
        assert exact.extra["experimental_supported_tools"] == raw["experimental_supported_tools"]
        assert exact.reasoning_effort_levels == ("low", "persistent")
        for messages in (None, {"persistent_instructions": ""}):
            off = resolve(declared={"model_messages": messages, "experimental_supported_tools": [],
                "default_reasoning_level": None, "supported_reasoning_levels": []})
            assert off.model_messages == messages and off.extra["experimental_supported_tools"] == []
            assert off.reasoning_effort_levels == ()
        prefix = resolve("sleep-local-other")
        assert prefix.context_window == raw["context_window"] and prefix.reasoning_effort_levels == ()
        with scoped_custom_model_catalog({}):
            other = resolve()
        for model in (prefix, other, resolve(api="openai-completions")):
            assert "persistent_instructions" not in model.model_messages
            assert "experimental_supported_tools" not in model.extra
        assert resolve().model_messages["persistent_instructions"] == raw["model_messages"]["persistent_instructions"]
    for invalid in ({"model_messages": []}, {"model_messages": {"persistent_instructions": False}},
            {"experimental_supported_tools": "send_user_message_async"}, {"experimental_supported_tools": [7]}):
        with pytest.raises(ValueError):
            parse_custom_model_catalog_payload({"models": [{**raw, **invalid}]})


@pytest.mark.asyncio
async def test_captured_model_replaces_instructions_and_retires_an_explicit_empty_template(tmp_path):
    host = setup(tmp_path)
    builder = ContextBuilder(workspace_root=host.workspace)
    state = AgentState(user_message="Keep my input.", workspace_root=host.workspace)
    await builder.start_turn(state.user_message, state)
    expected = []
    for template, supported, update in [
        ("  Ask{{ approval_request_channel }}.\n", ["send_user_message_async"], "Ask via functions.send_user_message_async."),
        ("Ask{{ approval_request_channel }}.", ["send_user_message_async"], None),
        ("Ask{{ approval_request_channel }}.", ["request_user_input_async"], REPLACEMENT + "Ask."),
        ("New instructions", [], REPLACEMENT + "New instructions"),
        ("\u2003 \t", [], REMOVAL), ("", [], None), ("Restored", [], "Restored"),
    ]:
        info = replace(host.snapshot.model_info, extra={"model_messages": {"persistent_instructions": template},
                                                       "experimental_supported_tools": supported})
        execution = replace(host.snapshot, thinking_level="persistent", model_info=info)
        builder.bind_tool_context(replace(host.context, model_execution=execution))
        messages = await builder.build(state)
        if update:
            expected.append(_block(update))
        blocks = [m for m in messages if m.content_kind == "persistent_mode.instructions"]
        assert [m.content for m in blocks] == expected
        assert all(m.role == "developer" and m.private_model_only and m.content_metadata == {
            "provenance": {"type": "harness", "hook": False}} for m in blocks)
        assert messages.index(blocks[0]) < next(i for i, m in enumerate(messages) if m.is_user_input)
        checkpoint = builder.export_snapshot()
        builder = ContextBuilder(workspace_root=host.workspace)
        builder.load_snapshot(checkpoint)
    cloned = clone_context_builder(builder)
    cloned.bind_tool_context(replace(host.context, model_execution=execution))
    cloned.start_new_context_window(state)
    assert "prefix_persistent_mode" not in cloned.export_snapshot()
    assert [m.content for m in await cloned.build(state) if m.content_kind == "persistent_mode.instructions"] == [
        _block("Restored")]


@pytest.mark.parametrize("source,internal,expected", [
    ("sdk", None, "Ask via functions.send_user_message_async."),
    ("subagent", None, "Ask."),
    ("sdk", "memory_consolidation", "Ask."),
    ("guardian", None, None),
    ("sdk", "guardian", None),
])
@pytest.mark.asyncio
async def test_approval_channel_requires_explicit_root_model_support(tmp_path, source, internal, expected):
    host = setup(tmp_path)
    info = replace(host.snapshot.model_info, extra={"experimental_supported_tools": ["send_user_message_async"],
        "model_messages": {"persistent_instructions": "Ask{{ approval_request_channel }}."}})
    execution = replace(host.snapshot, thinking_level="persistent", model_info=info)
    context = replace(host.context, model_execution=execution,
        run_context=replace(host.context.run_context, session_source=source),
        metadata={"internal_session_source": internal} if internal else {})
    builder = ContextBuilder(workspace_root=host.workspace)
    builder.bind_tool_context(context)
    messages = await builder.build("Question", AgentState(user_message="Question", workspace_root=host.workspace))
    blocks = [m.content for m in messages if m.content_kind == "persistent_mode.instructions"]
    assert blocks == ([_block(expected)] if expected else [])
    assert ("persistent_mode" in builder.export_snapshot()["world_state"]) == bool(expected)


@pytest.mark.parametrize("active", [True, False])
def test_retained_legacy_developer_fragments_require_replacement_or_removal(active):
    from backend.agent.persistent_mode_world_state import PersistentModeState
    from backend.llm.annotated_content import AnnotatedContent
    from backend.llm.base import LLMMessage
    from backend.llm.native_compaction import NATIVE_COMPACTION_TYPE

    previous = "\u2003" + _block("OLD").upper() + "\t"
    annotated = LLMMessage(role="developer", annotated_content=(
        AnnotatedContent.text("unrelated", "generic.developer_instructions", {}),
        AnnotatedContent.text(previous, "persistent_mode.instructions", {})))
    native = LLMMessage(role="assistant", provider_items=[{"type": NATIVE_COMPACTION_TYPE, "output": [
        {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": previous}]}]}])
    current = PersistentModeState("current" if active else "")
    for message in (annotated, native):
        for stored in ({}, {"persistent_mode": {"instructions": 7}}):
            snapshot, update = current.render_diff(stored, None, [message])
            assert update.content == _block(REPLACEMENT + "current" if active else REMOVAL)
            assert current.render_diff({"persistent_mode": snapshot}, None, [message, update]) == (snapshot, None)
    # With no retained developer fragment an orphaned checkpoint cannot suppress admission.
    saved = {"persistent_mode": PersistentModeState("current").snapshot()}
    _, update = current.render_diff(saved, None, [LLMMessage(role="user", content=previous)])
    assert (update.content if update else None) == (_block("current") if active else None)
