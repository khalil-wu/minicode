"""Production post-turn settlement and admission helpers; no inference or network.

The fixture seeds a real ContextBuilder with a synthetic accepted usage boundary
and a real parsed ContextWindowConfig. It invokes only the production settlement
and budget-admission helpers, not a complete Agent turn or AppServer request.
"""
import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from backend.agent.context import ContextBuilder
from backend.agent.context_window import ContextWindowConfig
from backend.agent.state import AgentState
from backend.agent.turn_iteration_execution import TurnIterationExecutor
from backend.config import LLMSettings, TokenBudget
from backend.llm.base import LLMMessage
from backend.llm.openai_adapter import OpenAIAdapter
from backend.services.context_budget import manage_context_budget


def forbid_network(request):
    raise AssertionError("This probe forbids external network requests")


async def main():
    async with httpx.AsyncClient(transport=httpx.MockTransport(forbid_network)) as client:
        adapter = OpenAIAdapter(LLMSettings(provider="custom", model="audit-post-turn",
            base_url="https://fixture.invalid/v1", api_key="fixture", wire_api="responses"), http_client=client)
        try:
            context = ContextBuilder(llm=adapter)
            context._model_context_window_config = ContextWindowConfig.from_settings({
                "model_context_window": 1000,
                "model_post_turn_compact_threshold_percent": 50,
            })
            context._context_window_model_info = SimpleNamespace(
                context_window=1000, max_context_window=1000,
                effective_context_window_percent=95, auto_compact_token_limit=None, extra={})
            context._history = [LLMMessage(role="user", content="task", is_user_input=True),
                LLMMessage(role="assistant", content="completed answer")]
            context._context_window_state.last_response_total_tokens = 600
            context._context_window_state.last_usage_history_count = len(context._history)
            state = AgentState(user_message="task")
            executor = object.__new__(TurnIterationExecutor)
            executor.context_builder = context
            executor.agent_state = state
            before_status = context.context_window_status()
            before_count = context._compaction_count
            settled = [event.type async for event in executor.settle_context(needs_follow_up=False, tool_schemas=[])]
            admission = [event.type async for event in manage_context_budget(context, state, TokenBudget(), [])]
            after_status = context.context_window_status()
            assert before_status["turn_end_compaction_threshold_reached"]
            assert not before_status["token_limit_reached"]
            assert settled == admission == []
            assert context._compaction_count == before_count
            print(json.dumps({
                "token_budget_enabled": context.token_budget_enabled,
                "async_compaction_enabled": context._async_compaction is not None,
                "before_status": before_status,
                "settlement_events": settled,
                "subsequent_admission_events": admission,
                "compaction_count_before": before_count,
                "compaction_count_after": context._compaction_count,
                "after_status": after_status,
                "external_network_requests": 0,
                "scope": "Real parsed config, ContextBuilder.status, executor.settle_context and manage_context_budget; synthetic accepted usage; no full turn or AppServer request",
            }, indent=2))
        finally:
            await adapter.aclose()


asyncio.run(main())
