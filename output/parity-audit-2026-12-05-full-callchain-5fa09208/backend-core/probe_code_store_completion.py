"""Actual JavaScript VM and production code runtime/store/wait consumers.

Only the host transport is replaced by a local adapter around the real CodeVM.
No nested tools, provider, network, UI, full Agent, or worker subprocess runs.
The long timer is cancelled immediately after observing the running writer.
"""
import asyncio
from dataclasses import replace
import hashlib
import json
from pathlib import Path
import sys
from types import SimpleNamespace as NS

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from backend.agent.code_execution import CodeExecutionRuntime
from backend.agent.code_execution_store import CodeExecutionStore
from backend.agent.code_execution_vm import CodeVM
from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.registry import ToolRegistry
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy


class InProcessTransport:
    def __init__(self):
        self.vm = CodeVM()

    async def step(self, *args, **kwargs):
        return await self.vm.step(*args, **kwargs)

    async def wait_failure(self):
        await asyncio.Future()

    async def aclose(self):
        self.vm.close()


async def main():
    store = CodeExecutionStore()
    store.create_vm = InProcessTransport
    run_context = RunContext()
    run_context.code_store = store
    tool_context = ToolExecutionContext(permission=PermissionContext(), run_context=run_context,
        workspace_root=ROOT, tool_registry=ToolRegistry(),
        metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: ToolsetPolicy()})
    runtime = CodeExecutionRuntime(context=ContextBuilder(), state=AgentState(user_message="audit"),
        tool_context=tool_context, permission_checker=NS(), skill_manager=None, turn_kernel=NS())

    async def execute(call_id, code):
        result = await runtime.execute(code, replace(tool_context, tool_call_id=call_id), yield_time_ms=3000)
        return json.loads(result.content)

    try:
        seed = await execute("seed", "store('shared', 'baseline'); text(load('shared'));")
        assert seed["status"] == "completed" and seed["output"] == ["baseline"]
        writer = await execute("writer", "store('shared','tentative'); text('stored'); await yield_control(); await new Promise(resolve => setTimeout(resolve, 60000));")
        assert writer["status"] == "running" and writer["output"] == ["stored"]
        live_values = dict(store.values)
        during_reader = await execute("during-reader", "text(load('shared'));")
        terminated = json.loads((await runtime.wait(writer["cell_id"], yield_time_ms=0, terminate=True)).content)
        after_values = dict(store.values)
        after_reader = await execute("after-reader", "text(load('shared'));")
        assert terminated["status"] == "cancelled"
        assert live_values == after_values == {"shared": "tentative"}
        assert during_reader["output"] == after_reader["output"] == ["tentative"]
        assert not store.cells
        paths = ["backend/agent/code_execution.py", "backend/agent/code_execution_store.py",
            "backend/agent/code_execution_vm.py", "backend/agent/code_execution_vm.js"]
        result = {
            "scope": "actual V8 CodeVM + production CodeExecutionRuntime/Store; in-process host transport; no nested tools/provider/UI/full Agent",
            "source_sha256": {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() for p in paths},
            "completed_writer_control": seed, "running_writer": writer,
            "session_values_while_writer_running": live_values, "reader_before_writer_completion": during_reader,
            "writer_termination": terminated, "session_values_after_termination": after_values,
            "reader_after_termination": after_reader,
            "reference_expected_shared_value_before_completion_and_after_termination": "baseline",
        }
        Path(__file__).with_suffix(".json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:
        await store.aclose()


asyncio.run(main())
