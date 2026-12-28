from __future__ import annotations

import asyncio
import pytest

from backend.agent.conversation_query_guard import ConversationQueryGuardRegistry
from backend.agent.message import AgentEvent
from backend.api.models import ChatRequest
from backend.services import chat_api_service


def test_chat_request_carries_durable_conversation_owner() -> None:
    request = ChatRequest(message="hello", conversation_id="conv-rest")

    assert request.conversation_id == "conv-rest"


def test_owned_query_events_closes_stream_when_generation_is_lost(monkeypatch) -> None:
    guards = ConversationQueryGuardRegistry()
    monkeypatch.setattr(chat_api_service, "conversation_query_guards", lambda: guards)
    claim = guards.try_start("conv-rest", owner_id="rest:first")
    assert claim is not None
    closed = False

    async def source():
        nonlocal closed
        try:
            yield AgentEvent.progress("first")
            guards.end(claim)
            replacement = guards.try_start("conv-rest", owner_id="ws:replacement")
            assert replacement is not None
            yield AgentEvent.progress("stale")
        finally:
            closed = True

    async def scenario() -> list[AgentEvent]:
        return [event async for event in chat_api_service._owned_query_events(source(), claim)]

    events = asyncio.run(scenario())

    assert [event.type for event in events] == ["agent.progress"]
    assert closed is True
    active = guards.active_claim("conv-rest")
    assert active is not None
    assert active.owner_id == "ws:replacement"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "case",
    ["app_server_read_only", "ws_plan_only", "explicit_deny_rule"],
)
async def test_rest_chat_inherits_persisted_owner_permissions_and_blocks_shell_writes(
    tmp_path, monkeypatch, case: str
) -> None:
    from types import SimpleNamespace
    from backend.agent.runtime import AgentRuntime
    from backend.api import routes_chat
    from backend.artifact.store import ArtifactStore
    from backend.config import AgentSettings, AppConfig, LLMSettings, PermissionSettings, TokenBudget
    from backend.conversations.repository import ConversationRepository
    from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
    from backend.permissions.checker import PermissionChecker
    from backend.tools.command_tool import RunCommandTool
    from backend.tools.read_file import ReadFileTool
    from backend.tools.registry import ToolRegistry

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    readable_file = workspace / "note.txt"
    readable_file.write_text("readable-owner-content", encoding="utf-8")
    forbidden_output = workspace / "rest-readonly-owner.txt"

    repo = ConversationRepository(tmp_path / "conversations")
    if case == "app_server_read_only":
        owner = repo.create_conversation(
            conversation_id=f"conv-{case}",
            workspace_root=str(workspace),
            permission_mode="plan",
            context_snapshot={
                "app_server_policy": {
                    "approval_policy": "never",
                    "sandbox_mode": "read-only",
                }
            },
        )
    elif case == "ws_plan_only":
        owner = repo.create_conversation(
            conversation_id=f"conv-{case}",
            workspace_root=str(workspace),
            permission_mode="plan",
        )
    else:
        owner = repo.create_conversation(
            conversation_id=f"conv-{case}",
            workspace_root=str(workspace),
            permission_mode="confirm",
            permission_deny_rules=["run_command"],
        )

    class _ToolScriptLLM(LLMAdapter):
        def __init__(self, tool_name: str, tool_args: dict[str, object]) -> None:
            self._tool_name = tool_name
            self._tool_args = tool_args
            self.calls = 0
            self.tool_results: list[str] = []

        async def stream_chat(self, messages, tools=None, metadata=None):
            self.calls += 1
            if self.calls == 1:
                yield StreamEvent(
                    type=StreamEventType.TOOL_CALL,
                    tool_calls=[
                        ToolCallEvent(
                            id=f"call-{self._tool_name}",
                            name=self._tool_name,
                            arguments=dict(self._tool_args),
                        )
                    ],
                )
                yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls")
                return
            for msg in messages:
                if getattr(msg, "role", "") == "tool":
                    self.tool_results.append(str(getattr(msg, "content", "")))
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="done", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")

        async def simple_chat(self, messages):
            return ""

    runtime = AgentRuntime(
        metrics_file=tmp_path / "metrics.jsonl",
        swarm_store_dir=tmp_path / "swarm",
        enable_lease_heartbeat=False,
    )
    config = AppConfig(
        llm=LLMSettings(api_key="offline", model="audit-model"),
        agent=AgentSettings(max_iterations=4, code_mode_only=False, stream_max_attempts=0),
        token_budget=TokenBudget(total=100_000, response_reserve=1024),
    )
    active_llm: list[_ToolScriptLLM] = []

    def _build_registry(artifact_store, *_args, **_kwargs):
        registry = ToolRegistry()
        registry.register(RunCommandTool(artifact_store))
        registry.register(ReadFileTool(artifact_store))
        return registry

    bootstrap = SimpleNamespace(
        create_tool_registry=_build_registry,
        create_permission_checker=lambda **kwargs: PermissionChecker(
            PermissionSettings(), workspace_root=kwargs.get("workspace_root")
        ),
        create_llm=lambda **_kwargs: active_llm[-1],
        mcp_manager=None,
    )
    monkeypatch.setattr("backend.conversations.repository.ConversationRepository", lambda: repo)
    monkeypatch.setattr(chat_api_service, "load_config", lambda **_kwargs: config)
    monkeypatch.setattr(chat_api_service, "default_runtime", lambda: runtime)
    monkeypatch.setattr(
        chat_api_service,
        "ArtifactStore",
        lambda: ArtifactStore(storage_dir=tmp_path / "artifacts"),
    )
    monkeypatch.setattr(routes_chat, "_state", SimpleNamespace(bootstrap=bootstrap))

    try:
        # 1. Mutating shell command via POST /api/chat must be denied by persisted owner policy.
        write_llm = _ToolScriptLLM(
            "run_command",
            {"command": f"printf 'policy-probe' > {forbidden_output.name}"},
        )
        active_llm.append(write_llm)
        write_response = await routes_chat.chat(
            ChatRequest(message="try write", conversation_id=owner.id)
        )
        assert not forbidden_output.exists()
        assert len(write_response.tool_calls) == 1
        assert write_response.tool_calls[0].status in {"denied", "blocked", "error"}

        # Persisted conversation policy must remain unchanged after REST invocation.
        reloaded = repo.get_conversation(owner.id)
        assert reloaded is not None
        assert reloaded.permission_mode == owner.permission_mode
        assert reloaded.permission_deny_rules == owner.permission_deny_rules
        assert reloaded.context_snapshot.get("app_server_policy") == owner.context_snapshot.get("app_server_policy")

        # 2. Read-only file inspection on the same owner still succeeds via REST.
        read_llm = _ToolScriptLLM("read_file", {"file_path": readable_file.name})
        active_llm.append(read_llm)
        read_response = await routes_chat.chat(
            ChatRequest(message="read note", conversation_id=owner.id)
        )
        assert read_response.status == "completed"
        assert len(read_response.tool_calls) == 1
        assert read_response.tool_calls[0].status == "success"
        assert any("readable-owner-content" in chunk for chunk in read_llm.tool_results)
    finally:
        await runtime.aclose(release_lease=True)
