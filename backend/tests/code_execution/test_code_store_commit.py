from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.agent.code_execution import CodeExecutionRuntime
from backend.agent.code_execution_store import CodeExecutionStore
from backend.agent.code_execution_vm import CodeVM
from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.registry import ToolRegistry
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy


ROOT = Path(__file__).resolve().parents[3]


@pytest.mark.asyncio
async def test_core014_code_mode_store_writes_commit_only_on_non_cancelled_completion():
    class InProcessTransport:
        def __init__(self):
            self.vm = CodeVM()

        async def step(self, *args, **kwargs):
            return await self.vm.step(*args, **kwargs)

        async def wait_failure(self):
            await asyncio.Future()

        async def aclose(self):
            self.vm.close()

    store = CodeExecutionStore()
    store.create_vm = InProcessTransport
    run_context = RunContext()
    run_context.code_store = store
    tool_context = ToolExecutionContext(
        permission=PermissionContext(),
        run_context=run_context,
        workspace_root=ROOT,
        tool_registry=ToolRegistry(),
        metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: ToolsetPolicy()},
    )
    runtime = CodeExecutionRuntime(
        context=ContextBuilder(),
        state=AgentState(user_message="audit"),
        tool_context=tool_context,
        permission_checker=SimpleNamespace(),
        skill_manager=None,
        turn_kernel=SimpleNamespace(),
    )

    async def execute(call_id: str, code: str):
        res = await runtime.execute(code, replace(tool_context, tool_call_id=call_id), yield_time_ms=3000)
        return json.loads(res.content)

    try:
        # 1) Normal completion publishes baseline and same-cell load sees its own write immediately.
        seed = await execute("seed", "store('shared', 'baseline'); text(load('shared'));")
        assert seed["status"] == "completed" and seed["output"] == ["baseline"]
        assert store.values == {"shared": "baseline"}

        # 2) Running writer sees its own tentative write locally, but does NOT publish to session store before completion.
        writer = await execute(
            "writer",
            "store('shared', 'tentative'); text(load('shared')); await yield_control(); await new Promise(resolve => setTimeout(resolve, 60000));",
        )
        assert writer["status"] == "running" and writer["output"] == ["tentative"]
        assert store.values == {"shared": "baseline"}

        # Concurrent reader cell B sees only committed baseline.
        during_reader = await execute("reader-b", "text(load('shared'));")
        assert during_reader["status"] == "completed" and during_reader["output"] == ["baseline"]

        # 3) Terminating writer discards tentative store write; baseline stays intact for cell C.
        terminated = json.loads((await runtime.wait(writer["cell_id"], yield_time_ms=0, terminate=True)).content)
        assert terminated["status"] == "cancelled"
        assert store.values == {"shared": "baseline"}
        after_reader = await execute("reader-c", "text(load('shared'));")
        assert after_reader["status"] == "completed" and after_reader["output"] == ["baseline"]

        # 4) Non-cancelled ordinary script error still commits writes made before throwing (Codex cell_actor/mod.rs).
        err_writer = await execute("err-writer", "store('from_error', 'kept'); throw new Error('boom');")
        assert err_writer["status"] == "failed"
        assert store.values["from_error"] == "kept"

        # 5) Store >8 MiB fails atomically without partially committing earlier keys from the same cell.
        oversized = await execute(
            "oversized",
            "store('partial_should_not_commit', 'nope'); store('huge', 'x'.repeat(9 * 1024 * 1024));",
        )
        assert oversized["status"] == "failed"
        assert "partial_should_not_commit" not in store.values
        assert "huge" not in store.values
        assert store.values["shared"] == "baseline"
    finally:
        await store.aclose()
