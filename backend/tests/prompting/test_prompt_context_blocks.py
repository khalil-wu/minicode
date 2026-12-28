from __future__ import annotations

import asyncio
import json
from datetime import datetime as RealDateTime, timezone
from pathlib import Path
import pytest

from backend.agent.context import ContextBuilder
from backend.agent.loop import AgentLoopSessionContext, run_agent_loop
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, PermissionSettings
from backend.llm.base import LLMAdapter, LLMMessage, StreamEvent, StreamEventType, ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.tools.registry import ToolRegistry
from backend.tools.base import ToolResult


class _CapturingLLM(LLMAdapter):
    def __init__(self) -> None:
        self.message_batches: list[list[LLMMessage]] = []

    async def stream_chat(self, messages: list[LLMMessage], tools=None):
        self.message_batches.append(messages)
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="ok")
        yield StreamEvent(type=StreamEventType.DONE)

    async def simple_chat(self, messages: list[LLMMessage]) -> str:
        self.message_batches.append(messages)
        return "ok"


class _PlanQuestionLLM(LLMAdapter):
    def __init__(self) -> None:
        self.message_batches: list[list[LLMMessage]] = []
        self.tool_names: list[set[str]] = []
        self.calls = 0

    async def stream_chat(self, messages: list[LLMMessage], tools=None):
        self.calls += 1
        self.message_batches.append(messages)
        self.tool_names.append({
            str((schema.get("function") or {}).get("name") or "")
            for schema in (tools or [])
        })
        if self.calls == 1:
            yield StreamEvent(
                type=StreamEventType.TOOL_CALL,
                tool_calls=[
                    ToolCallEvent(
                        id="plan-question",
                        name="request_user_input",
                        arguments={"questions": [{"id": "scope", "header": "Scope", "question": "Which scope?",
                            "options": [{"label": "Small", "description": "Implement the small scope."},
                                {"label": "Large", "description": "Implement the large scope."}]}]},
                    )
                ],
            )
            yield StreamEvent(type=StreamEventType.DONE)
        else:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="planning")
            yield StreamEvent(type=StreamEventType.DONE)

    async def simple_chat(self, messages: list[LLMMessage]) -> str:
        self.message_batches.append(messages)
        return "ok"


def test_context_builder_adds_runtime_blocks_as_leading_instructions() -> None:
    state = AgentState(user_message="inspect")
    state.prompt_context = {
        "environment": {
            "cwd": r"C:\repo & <unsafe>",
            "workspace_roots": [r"C:\repo & <unsafe>"],
            "shell": "powershell",
            "current_date": "2026-06-28",
            "timezone": "Asia/Shanghai",
            "permission": {
                "mode": "bypass",
                "source": "unit<test>",
                "workspace_scope": "project",
                "file_system_type": "unrestricted",
            },
        },
        "collaboration_mode": "default",
        "agent_mode": "review",
        "previous_turn_aborted": True,
    }

    ctx = ContextBuilder()
    asyncio.run(ctx.start_turn("inspect", state))
    messages = asyncio.run(ctx.build(state))
    system = messages[0].content
    user = next(message.content for message in messages if message.role == "user")

    assert [message.role for message in messages] == ["system", "developer", "developer", "user"]
    assert "<environment_context>" not in system
    assert "<environment_context>" in user
    assert r"<cwd>C:\repo &amp; &lt;unsafe&gt;</cwd>" in user
    assert r"<root>C:\repo &amp; &lt;unsafe&gt;</root>" in user
    expected_shell = "powershell"
    assert f"<shell>{expected_shell}</shell>" in user
    assert "<current_date>2026-06-28</current_date>" in user
    assert "<timezone>Asia/Shanghai</timezone>" in user
    assert 'permission_profile type="bypass" source="unit&lt;test&gt;"' in user
    assert 'file_system type="unrestricted" workspace_scope="project"' in user
    assert "<collaboration_mode>" not in user
    assert messages[1].content.startswith("## Environment\n")
    assert "# Collaboration Mode: Default" in messages[2].content
    assert messages[1].role == "developer"
    assert "<agent_mode>" in user
    assert "mode: review" in user
    assert "# Agent Mode: Review" in user
    assert "<turn_aborted>" in user
    assert "partially executed" in user
    assert user.rstrip().endswith("inspect")


def test_context_builder_does_not_invent_a_workspace_from_process_cwd(monkeypatch) -> None:
    async def unexpected_git_status(_workspace_root=None):
        raise AssertionError("git status must not run without a bound workspace")

    monkeypatch.setattr(
        "backend.agent.context.build_git_status_context_async",
        unexpected_git_status,
    )
    state = AgentState(user_message="hello")
    state.prompt_context = {"environment": {"cwd": "", "workspace_roots": []}}
    ctx = ContextBuilder()

    asyncio.run(ctx.start_turn("hello", state))
    messages = asyncio.run(ctx.build(state))
    user = messages[-1].content

    assert "<cwd></cwd>" in user
    assert "<workspace_roots />" in user
    assert str(Path.cwd()) not in user


@pytest.mark.parametrize("agent_mode,collaboration_mode", [("build", "default"), ("plan", "plan")])
def test_build_and_plan_use_only_official_developer_mode_fragment(agent_mode, collaboration_mode) -> None:
    from backend.agent.codex_prompts import codex_collaboration_mode

    state = AgentState(user_message="Inspect the source")
    state.prompt_context = {"agent_mode": agent_mode, "collaboration_mode": collaboration_mode}
    context = ContextBuilder()
    asyncio.run(context.start_turn(state.user_message, state))
    messages = asyncio.run(context.build(state))

    assert messages[1].role == "developer" and messages[1].content.startswith("## Environment\n")
    assert [message.content for message in messages[2:] if message.role == "developer"] == [codex_collaboration_mode(collaboration_mode)]
    assert all("<agent_mode>" not in str(message.content) for message in messages)
    assert all("# Agent Mode:" not in str(message.content) for message in messages)
    assert messages[-1].content.endswith(state.user_message)


def test_context_builder_exposes_host_resolved_user_directories(monkeypatch) -> None:
    monkeypatch.setenv("MINICODE_DESKTOP_DIR", r"C:\Desktop")
    monkeypatch.setenv("MINICODE_DOCUMENTS_DIR", r"C:\Users\ago\Documents")
    monkeypatch.setenv("MINICODE_DOWNLOADS_DIR", r"C:\Users\ago\Downloads")
    state = AgentState(user_message="create a document on my desktop")

    ctx = ContextBuilder()
    asyncio.run(ctx.start_turn(state.user_message, state))
    runtime_system = next(message.content for message in asyncio.run(ctx.build(state)) if message.role == "user")

    assert "<user_directories>" in runtime_system
    assert r"<desktop>C:\Desktop</desktop>" in runtime_system
    assert r"<documents>C:\Users\ago\Documents</documents>" in runtime_system
    assert r"<downloads>C:\Users\ago\Downloads</downloads>" in runtime_system


def test_context_builder_refreshes_implicit_session_date_across_midnight(monkeypatch) -> None:
    import backend.agent.context as context_module

    class _Clock:
        day = 1

        @classmethod
        def now(cls):
            return RealDateTime(2026, 7, cls.day, 10, 0, tzinfo=timezone.utc)

    monkeypatch.setattr(context_module, "datetime", _Clock)
    ctx = ContextBuilder()
    state = AgentState(user_message="hello")
    asyncio.run(ctx.start_turn("hello", state))
    first = asyncio.run(ctx.build(state))
    _Clock.day = 2
    second = asyncio.run(ctx.build(state))

    assert "<current_date>2026-07-01</current_date>" in first[-1].content
    assert "<current_date>2026-07-02</current_date>" in second[-1].content
    for messages in (first, second):
        users = [message for message in messages if message.is_user_input]
        assert len(users) == 1 and users[0].content.endswith("hello")


def test_context_builder_omits_turn_aborted_block_without_abort_signal() -> None:
    state = AgentState(user_message="hello")

    ctx = ContextBuilder()
    asyncio.run(ctx.start_turn("hello", state))
    messages = asyncio.run(ctx.build(state))
    user = next(message.content for message in messages if message.role == "user")

    assert [message.role for message in messages] == ["system", "developer", "developer", "user"]
    assert "<environment_context>" in user
    assert messages[1].content.startswith("## Environment\n")
    assert "# Collaboration Mode: Default" in messages[2].content
    assert "<turn_aborted>" not in user


def test_context_builder_keeps_runtime_instructions_transient_and_user_turn_stable() -> None:
    state = AgentState(user_message="今天有什么新闻")
    state.prompt_context = {
        "environment": {
            "cwd": r"C:\repo",
            "workspace_roots": [r"C:\repo"],
            "shell": "powershell",
            "current_date": "2026-07-01",
            "timezone": "Asia/Shanghai",
        },
        "previous_turn_aborted": True,
    }
    ctx = ContextBuilder()
    asyncio.run(ctx.start_turn(state.user_message, state))

    first = asyncio.run(ctx.build(state))
    second = asyncio.run(ctx.build(state))

    assert [message.role for message in first] == ["system", "developer", "developer", "user"]
    assert first[-1].content.endswith(state.user_message)
    assert "<environment_context>" in first[-1].content
    assert "<turn_aborted>" in first[-1].content
    assert [message.role for message in second] == ["system", "developer", "developer", "user"]
    assert second[-1].content == first[-1].content
    assert ctx.history_length == 1


def test_context_builder_freezes_old_user_runtime_bytes_and_updates_latest_turn() -> None:
    ctx = ContextBuilder()

    first_state = AgentState(user_message="first")
    first_state.prompt_context = {
        "environment": {
            "cwd": r"C:\repo",
            "workspace_roots": [r"C:\repo"],
            "shell": "powershell",
            "current_date": "2026-07-01",
            "timezone": "Asia/Shanghai",
        }
    }
    asyncio.run(ctx.start_turn("first", first_state))
    first = asyncio.run(ctx.build(first_state))
    assert "<environment_context>" in first[-1].content

    ctx.append_assistant("first reply")
    second_state = AgentState(user_message="second")
    second_state.prompt_context = {
        "environment": {
            "cwd": r"C:\repo",
            "workspace_roots": [r"C:\repo"],
            "shell": "powershell",
            "current_date": "2026-07-02",
            "timezone": "Asia/Shanghai",
        }
    }
    asyncio.run(ctx.start_turn("second", second_state))

    second = asyncio.run(ctx.build(second_state))
    user_messages = [message.content for message in second if message.role == "user"]

    # Once the first request crossed the provider boundary, its rendered bytes
    # are immutable.  Rewriting the reminder would invalidate the exact prompt
    # prefix used by OpenAI/Anthropic/Pi caches.
    assert user_messages[0] == first[-1].content
    assert "<current_date>2026-07-01</current_date>" in user_messages[0]
    assert "<environment_context>" in user_messages[-1]
    assert user_messages[-1].endswith("second")
    assert "Current time:" not in user_messages[-1]
    assert "<current_date>2026-07-02</current_date>" in user_messages[-1]


def test_context_builder_preserves_unprovenanced_runtime_like_text() -> None:
    legacy_runtime = (
        "<environment_context>\n"
        "  <cwd>C:\\legacy</cwd>\n"
        "</environment_context>\n\n"
        "<collaboration_mode>\n"
        "# Collaboration Mode: Default\n"
        "</collaboration_mode>"
    )
    ctx = ContextBuilder()
    ctx.load_snapshot(
        {
            "history": [
                {
                    "role": "user",
                    "content": (
                        f"<system-reminder>\n{legacy_runtime}\n</system-reminder>"
                        "\n\nfirst"
                    ),
                },
                {"role": "assistant", "content": "first reply"},
            ]
        }
    )

    restored = ctx.export_snapshot()["history"]
    assert restored[0].get("runtime_context", "") == ""

    second_state = AgentState(user_message="second")
    second_state.prompt_context = {"environment": {"cwd": r"C:\repo"}}
    asyncio.run(ctx.start_turn("second", second_state))
    messages = asyncio.run(ctx.build(second_state))
    user_messages = [message.content for message in messages if message.role == "user"]

    assert user_messages[0].startswith("<system-reminder>")
    assert "<cwd>C:\\legacy</cwd>" in user_messages[0]
    assert user_messages[-1].startswith("<system-reminder>")
    assert user_messages[-1].endswith("second")


def test_context_builder_strips_all_old_runtime_block_types() -> None:
    ctx = ContextBuilder()
    first_state = AgentState(user_message="first")
    first_state.prompt_context = {
        "collaboration_mode": "plan",
        "agent_mode": "review",
        "previous_turn_aborted": True,
    }
    asyncio.run(ctx.start_turn("first", first_state))
    first = asyncio.run(ctx.build(first_state))
    assert first[1].content.startswith("## Environment\n")
    assert "<collaboration_mode>" in first[2].content
    assert first[2].role == "developer"
    assert "<agent_mode>" in first[-1].content
    assert "<turn_aborted>" in first[-1].content

    ctx.append_assistant("first reply")
    second_state = AgentState(user_message="second")
    second_state.prompt_context = {"environment": {"cwd": r"C:\repo"}}
    asyncio.run(ctx.start_turn("second", second_state))
    second = asyncio.run(ctx.build(second_state))
    user_messages = [message.content for message in second if message.role == "user"]

    assert "<collaboration_mode>" not in user_messages[0]
    assert "<agent_mode>" in user_messages[0]
    assert "<turn_aborted>" in user_messages[0]
    assert "<environment_context>" in user_messages[-1]


def test_context_builder_ignores_legacy_tool_guidance_and_preserves_source_deltas() -> None:
    ctx = ContextBuilder()
    state = AgentState(user_message="work")
    # Old embedders may still set these dynamic attributes; they are not a
    # source-owned developer-instruction surface.
    state.tool_runtime_guidance = "Runtime contract: first tool set"
    state.prompt_context["environment"] = {"cwd": r"C:\repo"}
    asyncio.run(ctx.start_turn("work", state))
    first = asyncio.run(ctx.build(state))
    assert [message.role for message in first] == ["system", "developer", "developer", "user"]
    assert all("Runtime contract:" not in str(message.content) for message in first)
    ctx.append_assistant("checking", provider_items=[])
    state.tool_runtime_guidance = "Runtime contract: second tool set"
    state.prompt_context["deferred_tools_prompt_block"] = "<available-deferred-tools>exact_tool</available-deferred-tools>"
    source_delta = "<command_sessions>Current command sessions: 12 exited.</command_sessions>"
    state.prompt_context["runtime_deltas"] = source_delta
    second = asyncio.run(ctx.build(state))
    assert second[:len(first)] == first
    assert second[-1].role == "developer" and second[-1].content == source_delta
    assert all("<tool_runtime_context>" not in str(message.content) for message in second)
    assert all("exact_tool" not in str(message.content) for message in second)
    assert ctx.export_snapshot()["history"][-1]["content"] == source_delta


def test_context_builder_does_not_persist_runtime_only_updates_as_user_messages() -> None:
    ctx = ContextBuilder()
    first_state = AgentState(user_message="first")
    first_state.tool_runtime_guidance = "Runtime contract: first"
    asyncio.run(ctx.start_turn("first", first_state))
    asyncio.run(ctx.build(first_state))
    ctx.append_assistant("first reply")

    first_state.tool_runtime_guidance = "Runtime contract: changed"
    ctx.append_user_context(
        "<tool_runtime_context>\nlegacy standalone runtime update\n</tool_runtime_context>"
    )
    asyncio.run(ctx.build(first_state))
    ctx.append_assistant("second reply")

    second_state = AgentState(user_message="second")
    asyncio.run(ctx.start_turn("second", second_state))
    messages = asyncio.run(ctx.build(second_state))
    user_messages = [message.content for message in messages if message.role == "user"]

    assert "[runtime context omitted]" not in user_messages
    assert "Runtime contract: changed" not in "\n".join(user_messages)
    assert all("<tool_runtime_context>" not in message for message in user_messages)
    assert user_messages[-1].endswith("second")


def test_context_builder_stores_current_user_before_hook_context() -> None:
    state = AgentState(user_message="今天有什么新闻")
    state.prompt_context = {
        "environment": {
            "cwd": r"C:\repo",
            "workspace_roots": [r"C:\repo"],
            "shell": "powershell",
            "current_date": "2026-07-01",
            "timezone": "Asia/Shanghai",
        },
    }
    ctx = ContextBuilder()
    asyncio.run(ctx.start_turn(state.user_message, state))
    ctx.append_user_context("[hook] additional context")

    first = asyncio.run(ctx.build(state))
    second = asyncio.run(ctx.build(state))

    assert [message.role for message in first] == ["system", "developer", "developer", "user", "user"]
    assert first[1].content.startswith("## Environment\n")
    assert "<environment_context>" in first[3].content
    assert first[3].content.endswith(state.user_message)
    assert "[hook] additional context" in first[4].content
    assert [message.content for message in second] == [message.content for message in first]


def test_context_snapshot_preserves_sanitized_provider_items() -> None:
    ctx = ContextBuilder()
    encrypted = "encrypted-state"
    ctx.append_assistant(
        "ok",
        phase="final_answer",
        provider_items=[
            {"type": "reasoning", "id": "rs_1", "encrypted_content": encrypted},
            {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "lookup", "arguments": "{}"},
            {
                "type": "anthropic_message",
                "content": [
                    {"type": "thinking", "thinking": "hidden", "signature": "sig"},
                    {"type": "text", "text": "ok"},
                    {
                        "type": "server_tool_use",
                        "id": "srv_1",
                        "name": "web_search",
                        "input": {"query": "q"},
                    },
                ],
            },
            {"type": "chat_reasoning", "field": "reasoning_content", "content": "opaque reasoning"},
            {"type": "message", "content": "must be dropped"},
        ],
    )

    snapshot = ctx.export_snapshot()
    history = snapshot["history"]

    assert history[0]["phase"] == "final_answer"
    assert history[0]["provider_items"] == [
        {"type": "reasoning", "id": "rs_1", "encrypted_content": encrypted},
        {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "lookup", "arguments": "{}"},
        {
            "type": "anthropic_message",
            "content": [
                {"type": "thinking", "thinking": "hidden", "signature": "sig"},
                {"type": "text", "text": "ok"},
                {
                    "type": "server_tool_use",
                    "id": "srv_1",
                    "name": "web_search",
                    "input": {"query": "q"},
                },
            ],
        },
        {"type": "chat_reasoning", "field": "reasoning_content", "content": "opaque reasoning"},
    ]

    restored = ContextBuilder()
    restored.load_snapshot(snapshot)
    restored_history = restored.export_snapshot()["history"]

    assert restored_history[0]["phase"] == "final_answer"
    assert restored_history[0]["provider_items"] == history[0]["provider_items"]


def test_context_snapshot_persists_message_timestamp_for_pi_replay() -> None:
    ctx = ContextBuilder()
    ctx.append_user("hello")
    original_timestamp = ctx._history[0].timestamp_ms
    assert original_timestamp is not None

    snapshot = ctx.export_snapshot()
    assert snapshot["history"][0]["timestamp_ms"] == original_timestamp

    restored = ContextBuilder()
    restored.load_snapshot(snapshot)
    assert restored._history[0].timestamp_ms == original_timestamp


def test_context_snapshot_round_trip_keeps_large_provider_visible_messages_exact() -> None:
    """Resume snapshots must not rewrite the bytes used for a cache prefix."""
    user_content = "user-start\n" + ("用户内容🙂\n" * 900) + "user-end"
    assistant_content = "assistant-start\n" + ("assistant 内容\n" * 900) + "assistant-end"
    tool_content = "tool-start\n" + ("tool output\n" * 220) + "tool-end"
    builder = ContextBuilder()
    builder.append_user(user_content)
    builder.append_assistant_tool_calls(
        [ToolCallEvent(id="call-large", name="read_file", arguments={})],
        content=assistant_content,
    )
    builder.append_tool_result(
        "call-large",
        "read_file",
        ToolResult(content=tool_content),
    )
    before = builder.export_snapshot()

    restored = ContextBuilder()
    restored.load_snapshot(before)
    after = restored.export_snapshot()

    assert [item["content"] for item in after["history"]] == [
        item["content"] for item in before["history"]
    ]
    assert after["history"][-1]["content"] == tool_content
    assert "快照截断" not in str(after)
    assert "snapshot" not in str(after["history"])


def test_agent_loop_populates_plan_mode_environment_and_abort_blocks(tmp_path: Path) -> None:
    llm = _CapturingLLM()

    async def run() -> None:
        async for _event in run_agent_loop(
            user_message="say hi",
            llm=llm,
            tool_registry=ToolRegistry(),
            artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
            permission_checker=PermissionChecker(
                settings=PermissionSettings(),
                workspace_root=tmp_path,
            ),
            agent_settings=AgentSettings(max_iterations=1),
            permission_context=PermissionContext(
                mode="plan",
                source="unit",
                workspace_scope="project",
            ),
            session_context=AgentLoopSessionContext(
                    workspace_root=tmp_path,
                    session_id="session_123",
                    metadata={
                        "conversation_id": "conv_123",
                        "assistant_message_id": "assistant_123",
                        "agent_mode": "explore",
                    },
                    run_context=RunContext(
                        agent_runtime=AgentRuntime(),
                        previous_turn_aborted=True,
                    ),
                ),
        ):
            pass

    asyncio.run(run())

    assert llm.message_batches
    user = llm.message_batches[0][-1].content
    assert f"<cwd>{tmp_path}</cwd>" in user
    assert f"<root>{tmp_path}</root>" in user
    assert 'permission_profile type="plan" source="unit"' in user
    assert 'file_system type="read_only" workspace_scope="project"' in user
    assert "<collaboration_mode>" not in user
    assert any(message.role == "developer" and "# Collaboration Mode: Default" in message.content for message in llm.message_batches[0])
    assert "# Agent Mode: Explore" in user
    assert "Map the problem space" in user
    assert "<turn_aborted>" in user
    assert "say hi" in user


@pytest.mark.parametrize("permission_mode,filesystem", [("plan", "read_only"), ("bypass", "unrestricted")])
def test_plan_question_keeps_host_permissions_and_native_tools_on_next_iteration(tmp_path: Path, permission_mode, filesystem) -> None:
    llm = _PlanQuestionLLM()
    registry = ToolRegistry()
    answers = []
    events = []

    async def answer(call_id):
        answers.append(call_id)
        return {"answers": {"scope": {"answers": ["Small"]}}}

    async def run() -> None:
        async for event in run_agent_loop(
            user_message="make a plan first",
            llm=llm,
            tool_registry=registry,
            artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
            permission_checker=PermissionChecker(
                settings=PermissionSettings(),
                workspace_root=tmp_path,
            ),
            agent_settings=AgentSettings(max_iterations=2),
            permission_context=PermissionContext(mode=permission_mode, source="unit"),
            approval_handler=answer,
            session_context=AgentLoopSessionContext(
                workspace_root=tmp_path,
                session_id="session_plan_switch",
                metadata={
                    "agent_runtime": AgentRuntime(),
                    "conversation_id": "conv_plan_switch",
                    "agent_mode": "plan",
                },
            ),
        ):
            events.append(event)

    asyncio.run(run())

    assert len(llm.message_batches) >= 2
    second_runtime_system = "\n\n".join(
        message.content
        for message in llm.message_batches[1]
        if message.role in {"developer", "user"}
    )
    assert f'permission_profile type="{permission_mode}"' in second_runtime_system
    assert f'file_system type="{filesystem}"' in second_runtime_system
    assert "# Plan Mode (Conversational)" in second_runtime_system
    assert "must not perform **mutating** actions" in second_runtime_system
    assert "request_user_input" in llm.tool_names[1]
    assert not ({"enter_plan_mode", "exit_plan_mode"} & set.union(*llm.tool_names))
    assert answers == ["plan-question"]
    request = next(event for event in events if event.type == "request_user_input")
    assert request.data["isBlocking"] is True
    response = next(message for message in llm.message_batches[1] if message.tool_call_id == "plan-question")
    assert json.loads(response.content) == {"answers": {"scope": {"answers": ["Small"]}}}


def test_session_timezone_is_an_iana_name_or_offset_never_localized_text() -> None:
    import re

    from backend.agent.context import local_timezone_name

    name = local_timezone_name()
    # A localized display name such as the Windows ANSI-code-page rendering
    # of "China Standard Time" is neither an IANA zone nor an offset.
    assert re.fullmatch(r"[A-Za-z_]+(?:/[A-Za-z_+\-0-9]+)*|UTC[+-]\d{2}:\d{2}|UTC", name), name
    assert name.isascii()


@pytest.mark.parametrize("body", [
    "< think>PRIVATE_MARKER</ think>",
    "<think>PRIVATE_MARKER< / think>",
    "<thinking note='" + "x" * 80 + "'>PRIVATE_MARKER</thinking>",
    "<|im_start|><think>PRIVATE_MARKER</think><|im_end|>",
])
def test_stream_control_tags_are_independent_of_chunk_partition(body):
    from backend.agent.stream_sanitizer import ThinkingStreamSanitizer, scrub_thinking_tags

    text = "before " + body + " after"
    assert scrub_thinking_tags(text) == "before  after"
    for split in range(len(text) + 1):
        sanitizer = ThinkingStreamSanitizer()
        result = sanitizer.feed(text[:split]) + sanitizer.feed(text[split:]) + sanitizer.finish()
        assert result == "before  after", split


def test_stream_sanitizer_preserves_non_control_prose_and_memory_citation_chunks():
    from backend.agent.stream_sanitizer import ThinkingStreamSanitizer

    prose = "<internal-api> and <think-tank> and <reasoning-engine>"
    body = "<rollout_ids>source-1</rollout_ids>"
    citation = f"<minicode-memory-citation>{body}</minicode-memory-citation>"
    for split in range(len(citation) + 1):
        sanitizer = ThinkingStreamSanitizer()
        result = sanitizer.feed(prose + citation[:split]) + sanitizer.feed(citation[split:]) + sanitizer.finish()
        assert result == prose
        assert sanitizer.citations == [body]


@pytest.mark.parametrize("api", ["chat", "responses"])
def test_native_media_identity_is_not_sent_as_an_openai_wire_key(api):
    import httpx
    import json
    from backend.config import LLMSettings
    from backend.llm.openai_adapter import OpenAIAdapter

    async def scenario():
        requests = []

        def reply(request):
            requests.append(json.loads(request.content))
            event = {"choices": [{"delta": {"content": "Done"}, "finish_reason": "stop"}]} if api == "chat" else {
                "type": "response.completed", "response": {"status": "completed", "output_text": "Done", "output": []},
            }
            return httpx.Response(200, text="data: " + json.dumps(event) + "\n\ndata: [DONE]\n\n")

        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            adapter = OpenAIAdapter(LLMSettings(api_key="fixture", model="fixture", wire_api=api), http_client=client)
            message = LLMMessage(role="user", content="Inspect", images=[
                {"media_type": "image/png", "data": "aW1hZ2U=", "artifact_id": "private-image-id"},
            ], documents=[{"media_type": "application/pdf", "data": "JVBERg==", "file_name": "input.pdf", "artifact_id": "private-pdf-id"}])
            try:
                events = [event async for event in adapter.stream_chat([message])]
                assert events[-1].type == StreamEventType.DONE
            finally:
                await adapter.aclose()
        assert "artifact_id" not in json.dumps(requests[0])
        assert "private-image-id" not in json.dumps(requests[0])
        parts = (requests[0]["messages"] if api == "chat" else requests[0]["input"])[0]["content"]
        assert any(part["type"] in {"image_url", "input_image"} for part in parts)
        if api == "responses":
            assert any(part["type"] == "input_file" for part in parts)

    asyncio.run(scenario())


def test_anthropic_native_media_and_tool_result_pick_only_native_form_fields():
    import json
    from backend.llm.anthropic_adapter import AnthropicAdapter

    image = {"media_type": "image/png", "data": "aW1hZ2U=", "artifact_id": "private-image-id"}
    document = {"media_type": "application/pdf", "data": "JVBERg==", "file_name": "input.pdf", "artifact_id": "private-pdf-id"}
    system, messages = AnthropicAdapter._convert_messages([
        LLMMessage(role="user", content="Inspect", images=[image], documents=[document]),
        LLMMessage(role="assistant", tool_calls=[ToolCallEvent(id="call", name="inspect", arguments={})]),
        LLMMessage(role="tool", tool_call_id="call", content="Result", images=[image]),
    ])
    assert "artifact_id" not in json.dumps(messages)
    assert "private-image-id" not in json.dumps(messages)
    native = [part for part in messages[0]["content"] if part["type"] in {"image", "document"}]
    assert len(native) == 2
    assert all(set(part["source"]) == {"type", "media_type", "data"} for part in native)


def test_developer_instructions_flows_from_config_through_context_reuse_compaction_and_workspace_switch(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json
    from backend.config import load_config

    class _DeveloperTestLLM(LLMAdapter):
        async def stream_chat(self, messages: list[LLMMessage], tools=None):
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="ok")
            yield StreamEvent(type=StreamEventType.DONE)

        async def simple_chat(self, messages: list[LLMMessage], **_kwargs) -> str:
            return "SUMMARY_OK"

    state_root = tmp_path / "state"
    state_root.mkdir()
    settings_path = state_root / "settings.json"
    ws_a = tmp_path / "ws_a"
    ws_b = tmp_path / "ws_b"
    ws_a.mkdir()
    ws_b.mkdir()
    (ws_a / "AGENTS.md").write_text("WS_A_AGENTS_MARKER", encoding="utf-8")
    (ws_b / "AGENTS.md").write_text("WS_B_AGENTS_MARKER", encoding="utf-8")

    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state_root))
    monkeypatch.setattr("backend.config.SETTINGS_FILE", settings_path)
    monkeypatch.setattr("backend.config_helpers.SETTINGS_FILE", settings_path)

    settings_path.write_text(
        json.dumps({"developer_instructions": "DEV_MARKER_V1"}),
        encoding="utf-8",
    )
    cfg_a = load_config(cwd=ws_a)
    assert cfg_a.developer_instructions == "DEV_MARKER_V1"

    builder = ContextBuilder(
        token_budget=cfg_a.token_budget,
        agent_settings=cfg_a.agent,
        llm=_DeveloperTestLLM(),
        conversation_id="dev-inst-conv",
        workspace_root=ws_a,
        developer_instructions=cfg_a.developer_instructions,
    )
    builder.append_user("USER_TURN_1")
    msgs_v1 = builder._render_prompt_messages(AgentState(user_message="USER_TURN_1"), ws_a)
    dev_msgs_v1 = [m for m in msgs_v1 if m.role == "developer" and "DEV_MARKER_V1" in str(m.content)]
    assert len(dev_msgs_v1) == 1
    sys_idx = next(i for i, m in enumerate(msgs_v1) if m.role == "system")
    dev_idx = msgs_v1.index(dev_msgs_v1[0])
    user_idx = next(i for i, m in enumerate(msgs_v1) if m.role == "user" and "USER_TURN_1" in str(m.content))
    assert sys_idx < dev_idx < user_idx

    # Compaction retains configured developer_instructions in subsequent prompt renders.
    builder.append_assistant("ASSISTANT_TURN_1")
    builder.append_user("USER_TURN_2")
    builder.append_assistant("ASSISTANT_TURN_2")
    asyncio.run(builder.compact(manual=True))
    msgs_post_compact = builder._render_prompt_messages(AgentState(user_message="USER_TURN_3"), ws_a)
    assert [m.content for m in msgs_post_compact if m.role == "developer"].count("DEV_MARKER_V1") == 1

    # session/mod.rs:5515-5556 retains previously admitted instructions on
    # ordinary turns. compact.rs:431-442 installs the replacement's settings.
    settings_path.write_text(json.dumps({"developer_instructions": "DEV_MARKER_V2"}), encoding="utf-8")
    cfg_a2 = load_config(cwd=ws_a)
    assert cfg_a2.developer_instructions == "DEV_MARKER_V2"
    builder._developer_instructions = cfg_a2.developer_instructions
    steady = builder._render_prompt_messages(AgentState(user_message="USER_TURN_3"), ws_a)
    assert [m.content for m in steady if m.role == "developer"].count("DEV_MARKER_V1") == 1
    assert not any("DEV_MARKER_V2" in str(m.content) for m in steady)
    asyncio.run(builder.compact(manual=True))
    msgs_v2 = builder._render_prompt_messages(AgentState(user_message="USER_TURN_3"), ws_a)
    assert [m.content for m in msgs_v2 if m.role == "developer"].count("DEV_MARKER_V2") == 1
    assert "DEV_MARKER_V1" not in "\n".join(str(m.content) for m in msgs_v2 if m.role == "developer")

    settings_path.write_text(json.dumps({"developer_instructions": "   \n\t  "}), encoding="utf-8")
    # config/mod.rs:4310 and session/mod.rs:5106-5111 preserve nonempty
    # whitespace. Removing the setting clears the slot on replacement.
    cfg_spaces = load_config(cwd=ws_a)
    assert cfg_spaces.developer_instructions == "   \n\t  "
    builder._developer_instructions = cfg_spaces.developer_instructions
    asyncio.run(builder.compact(manual=True))
    spaces = builder._render_prompt_messages(AgentState(user_message="USER_TURN_4"), ws_a)
    assert [m.content for m in spaces if m.role == "developer"].count("   \n\t  ") == 1
    assert not any("DEV_MARKER" in str(m.content) for m in spaces)

    settings_path.write_text("{}", encoding="utf-8")
    cfg_blank = load_config(cwd=ws_a)
    assert cfg_blank.developer_instructions is None
    builder._developer_instructions = cfg_blank.developer_instructions
    asyncio.run(builder.compact(manual=True))
    msgs_blank = builder._render_prompt_messages(AgentState(user_message="USER_TURN_4"), ws_a)
    assert not any("DEV_MARKER" in str(m.content) or not str(m.content).strip() for m in msgs_blank if m.role == "developer")

    # Workspace-scoped developer_instructions isolates workspace B from workspace A.
    from backend.workspace.trust import trust_created_task_directory

    monkeypatch.setattr(
        "backend.workspace.trust.TRUSTED_WORKSPACES_FILE",
        state_root / "trusted_workspaces.json",
    )
    settings_path.write_text("{}", encoding="utf-8")
    (ws_a / ".git").mkdir()
    (ws_b / ".git").mkdir()
    trust_created_task_directory(ws_a)
    trust_created_task_directory(ws_b)
    (ws_a / ".minicode").mkdir()
    (ws_a / ".minicode" / "config.toml").write_text('developer_instructions = "WS_A_ONLY_DEV"\n', encoding="utf-8")
    (ws_b / ".minicode").mkdir()
    (ws_b / ".minicode" / "config.toml").write_text('developer_instructions = "WS_B_ONLY_DEV"\n', encoding="utf-8")
    cfg_b = load_config(cwd=ws_b)
    assert cfg_b.developer_instructions == "WS_B_ONLY_DEV"
    builder_b = ContextBuilder(
        token_budget=cfg_b.token_budget,
        agent_settings=cfg_b.agent,
        llm=_DeveloperTestLLM(),
        conversation_id="dev-inst-conv-b",
        workspace_root=ws_b,
        developer_instructions=cfg_b.developer_instructions,
    )
    builder_b.append_user("HELLO_B")
    msgs_b = builder_b._render_prompt_messages(AgentState(user_message="HELLO_B"), ws_b)
    dev_text_b = "\n".join(str(m.content) for m in msgs_b if m.role == "developer")
    assert "WS_B_ONLY_DEV" in dev_text_b and "WS_A_ONLY_DEV" not in dev_text_b
