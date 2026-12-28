"""Source connection gates exercised through the real provider stream owner."""
from __future__ import annotations

from dataclasses import replace

import httpx
import pytest

from backend.agent.context import ContextBuilder
from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, AppConfig, LLMSettings, PermissionSettings
from backend.feature_flags import load_feature_flags
from backend.llm.base import LLMAdapter, LLMMessage, LLMTurnContext, StreamEvent, StreamEventType
from backend.llm.capabilities import capabilities_from_openai_settings
from backend.permissions.checker import PermissionChecker
from backend.tools.registry import ToolRegistry


class UnreachableModel(LLMAdapter):
    def __init__(self, settings, on_first_request=None):
        self._settings = settings
        self.calls = 0
        self.on_first_request = on_first_request

    @property
    def capabilities(self):
        return capabilities_from_openai_settings(self._settings, provider=self._settings.provider)

    async def simple_chat(self, messages, **kwargs):
        raise AssertionError("This sampling fixture must not start an auxiliary request")

    async def stream_chat(self, messages, tools=None, metadata=None):
        self.calls += 1
        if self.calls == 1 and self.on_first_request is not None:
            self.on_first_request()
        if self.calls <= 2:
            raise httpx.ConnectError("The fixture provider cannot be reached")
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Connection restored.", phase="final_answer")
        yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")


async def run_unreachable(tmp_path, monkeypatch, *, route, features=None, managed=None,
                          internal_source=None, session_source="sdk", aws=None, legacy_enabled=True,
                          change_selection=False, default_aws=None):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    monkeypatch.setenv("MINICODE_HOME", str(tmp_path / "home"))
    waits = []

    async def record_wait(delay, cancel_event):
        waits.append(delay)

    monkeypatch.setattr("backend.agent.provider_stream_transport.sleep_or_cancel", record_wait)
    monkeypatch.setattr("backend.agent.provider_stream_error_event.sleep_or_cancel", record_wait)
    if route == "exception":
        # SDK adapters normally normalize failures to ERROR events. This keeps
        # the iterator exception intact so FirstByteWaiter exercises the other
        # real retry entrance, without replacing either retry handler.
        def raw_stream(adapter, messages, tools=None, metadata=None):
            return adapter.stream_chat(messages, tools=tools, metadata=metadata)
        monkeypatch.setattr("backend.agent.provider_stream_runtime.safe_stream_chat_with_request_metadata", raw_stream)

    settings = LLMSettings(provider="custom", model="connection-fixture", api_key="offline",
        base_url="https://fixture.invalid/v1", wire_api="responses", aws=aws)
    config = AppConfig(llm=settings,
        feature_flags=load_feature_flags({"features": features or {}}, managed_requirements=managed or {}),
        agent=AgentSettings(max_iterations=3, max_turn_seconds=20, code_mode_only=False,
            stream_max_attempts=1, stream_connection_retries_enabled=legacy_enabled))
    if default_aws is not None:
        config = replace(config, llm=replace(settings, aws=default_aws))
    monkeypatch.setattr("backend.config.load_config", lambda **_: config)
    adapter = UnreachableModel(settings)
    runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl", swarm_store_dir=tmp_path / "swarm",
        enable_lease_heartbeat=False)
    snapshot = ModelExecutionSnapshot(config=config, llm=adapter, provider="custom", model=settings.model)
    owner = RunContext(agent_runtime=runtime, model_execution=snapshot, session_source=session_source)
    if change_selection:
        def replace_selected_model():
            other_config = replace(config, feature_flags=load_feature_flags({"features": {
                "unbounded_connection_retries": not config.feature_flags.enabled("unbounded_connection_retries", True)}},
                managed_requirements={}))
            owner.model_execution = replace(snapshot, config=other_config)
        adapter.on_first_request = replace_selected_model
    builder = ContextBuilder(llm=adapter, token_budget=config.token_budget, workspace_root=tmp_path)
    session = AgentSession(llm=adapter, tool_registry=ToolRegistry(),
        artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path), agent_settings=config.agent,
        token_budget=config.token_budget, context_builder=builder)
    state = AgentState(user_message="Check provider connectivity", workspace_root=tmp_path, conversation_id="connection")
    metadata = {"internal_session_source": internal_source} if internal_source is not None else {}
    try:
        events = [event async for event in QueryEngine().submit(QuerySubmission(session=session, state=state,
            user_message=state.user_message, runtime=AgentLoopSessionContext(workspace_root=tmp_path,
                session_id="connection-session", metadata=metadata, run_context=owner)))]
        return adapter.calls, state, waits, events
    finally:
        await session.aclose()
        await runtime.aclose(release_lease=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["error_event", "exception"])
@pytest.mark.parametrize("options,unbounded", [
    ({}, True),
    ({"session_source": "subagent"}, True),
    ({"default_aws": {"region": "us-east-1", "endpoint": "runtime"}}, True),
    ({"features": {"unbounded_connection_retries": False}}, False),
    ({"features": {"unbounded_connection_retries": True}, "managed": {"unbounded_connection_retries": False}}, False),
    ({"internal_source": "guardian"}, False),
    ({"internal_source": "memory_consolidation"}, False),
    ({"session_source": "guardian"}, False),
    ({"aws": {"region": "us-east-1", "endpoint": "mantle"}}, False),
    ({"aws": {"region": "us-east-1", "endpoint": "runtime"}}, False),
    ({"legacy_enabled": False}, False),
])
async def test_connection_retry_gates_reach_both_receiving_stream_paths(tmp_path, monkeypatch, route, options, unbounded):
    calls, state, waits, events = await run_unreachable(tmp_path, monkeypatch, route=route, **options)
    assert calls == (3 if unbounded else 2)
    assert (state.terminal_status == "completed") is unbounded
    if unbounded:
        assert waits == [5.0, 10.0]
    else:
        assert len(waits) == 1 and 0.18 <= waits[0] <= 0.22
    reconnects = [event.data for event in events if event.type == "agent.progress"
        and event.data.get("provider_state") == "reconnecting" and event.data.get("retry_after_ms") is not None]
    assert reconnects
    assert all((row.get("max_retries") is None) is unbounded for row in reconnects)


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["error_event", "exception"])
@pytest.mark.parametrize("enabled", [False, True])
async def test_inflight_retry_uses_issuing_model_policy_after_selected_model_changes(tmp_path, monkeypatch, route, enabled):
    calls, state, waits, _ = await run_unreachable(tmp_path, monkeypatch, route=route,
        features={"unbounded_connection_retries": enabled}, change_selection=True)
    assert calls == (3 if enabled else 2)
    assert state.terminal_status == ("completed" if enabled else "failed")
    if enabled:
        assert waits == [5.0, 10.0]
    else:
        assert len(waits) == 1 and waits[0] < 1


@pytest.mark.asyncio
@pytest.mark.parametrize("background,expected_attempts", [(False, 3), (True, 1)])
async def test_remote_compaction_connection_failure_keeps_its_auxiliary_budget(monkeypatch, background, expected_attempts):
    from backend.llm.openai_adapter import OpenAIAdapter

    monkeypatch.setattr("backend.llm.base._SIDE_QUERY_BASE_DELAY_SECONDS", 0)
    requests = []

    def unreachable(request):
        requests.append(request)
        raise httpx.ConnectError("The compaction endpoint cannot be reached", request=request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(unreachable)) as client:
        settings = LLMSettings(provider="custom", model="compaction-fixture", api_key="offline",
            base_url="https://fixture.invalid/v1", wire_api="responses")
        adapter = OpenAIAdapter(settings, http_client=client)
        adapter.configure_remote_compaction("v2")
        turn = LLMTurnContext()
        try:
            with pytest.raises(httpx.ConnectError):
                await adapter.compact_context_v2([LLMMessage("user", "Keep this task", is_user_input=True)],
                    turn_context=turn, background=background)
            assert len(requests) == expected_attempts
            assert turn.side_call_records[0]["operation"] == "compact"
            assert turn.side_call_records[0]["attempts"] == expected_attempts
            assert turn.side_call_records[0]["status"] == "failed"
        finally:
            await adapter.aclose()
