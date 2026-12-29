from __future__ import annotations

import asyncio
import re
from types import SimpleNamespace

import pytest

from backend.agent.run_context import RunContext
from backend.hooks.manager import HookEvent, HookManager, _HookEntry
from backend.tools.registry import ToolRegistry
from backend.ws.agent_runner import _clear_session_llm_cache, _lease_session_llm_for_task


@pytest.mark.asyncio
async def test_async_prompt_hook_keeps_model_lease_after_parent_exit():
    class Adapter:
        def __init__(self):
            self.started, self.release, self.closed = asyncio.Event(), asyncio.Event(), asyncio.Event()
        async def side_query(self, *args, **kwargs):
            self.started.set()
            await self.release.wait()
            return '{"ok":true}'
        async def aclose(self):
            self.closed.set()
    adapter = Adapter()
    session = SimpleNamespace(_llm_adapter_cache={"old": adapter})
    end = asyncio.Event()
    parent = asyncio.create_task(end.wait())
    _lease_session_llm_for_task(session, adapter, parent)
    owner = RunContext(retain_model=lambda llm, task: _lease_session_llm_for_task(session, llm, task))
    manager = HookManager(hooks={HookEvent.USER_PROMPT_SUBMIT: [_HookEntry(matcher=re.compile(".*"),
        hook_type="prompt", prompt="Check condition", run_async=True)]})
    manager.bind_runtime(llm=adapter, tool_registry=ToolRegistry(),
        tool_context=SimpleNamespace(run_context=owner, metadata={}, emit_event=None))
    try:
        await manager.run_user_prompt_submit("Start")
        await asyncio.wait_for(adapter.started.wait(), 1)
        _clear_session_llm_cache(session)
        end.set()
        await parent
        await asyncio.sleep(0)
        assert not adapter.closed.is_set()
        assert manager.pending_async_hooks == 1 and len(owner.lifecycle_cleanup_tasks) == 1
        adapter.release.set()
        await manager.drain_async_hooks()
        await asyncio.wait_for(adapter.closed.wait(), 1)
    finally:
        end.set()
        adapter.release.set()
        await asyncio.gather(parent, return_exceptions=True)
        await manager.finalize_async_hooks()
