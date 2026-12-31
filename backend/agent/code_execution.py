"""Code cells compose canonical tools; only selected outputs enter model history."""
from __future__ import annotations

import asyncio
import json
import time
from copy import deepcopy
from contextlib import aclosing, nullcontext
from dataclasses import asdict, dataclass, field, fields, replace
from typing import Any
from uuid import uuid4

from backend.agent.code_execution_output import native_content_items, normalize_runtime_item, selected_media
from backend.agent.code_execution_store import CodeCellReceipt
from backend.agent.context import ContextBuilder
from backend.agent.message import AgentEvent
from backend.agent.nested_tool_events import publish_tool_event
from backend.agent.state import AgentState
from backend.agent.tool_batch_runner import ToolBatchRunner
from backend.agent.turn_kernel import TurnKernel
from backend.async_cleanup import CANCELLATION_DRAIN_TIMEOUT_SECONDS, cancel_and_drain_receipt, to_thread_cancel_safe
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import ToolCallSource, ToolExecutionContext
from backend.tools.base import CodeModeToolResult, ToolResult, artifact_owner_workspace_root
from backend.tools.registry import ToolRegistry
from backend.tools.schema import code_mode_tool_description, code_mode_tool_name
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy

CODE_TOOLS = frozenset({"exec", "wait", "tool_exec", "tool_wait"})
SOURCE_WAIT_YIELD_TIME_MS = 10000


@dataclass
class CodeCell:
    id: str
    parent: ToolExecutionContext
    code: str
    allowed_names: frozenset[str]
    catalog: list[dict]
    registry: ToolRegistry
    policy: ToolsetPolicy
    cancel: asyncio.Event = field(default_factory=asyncio.Event)
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    replies: asyncio.Queue[dict] = field(default_factory=asyncio.Queue)
    output: list[dict] = field(default_factory=list)
    output_segments: list[list[dict]] = field(default_factory=list)
    max_output_tokens: int = 10000
    tool_name: str = "tool_exec"
    task: asyncio.Task | None = None
    status: str = "running"
    terminated: bool = False
    error: str = ""
    discarded_calls: int = 0
    pending_tools: dict[str, str] = field(default_factory=dict)
    image_artifacts: dict[tuple[str, str, str], dict] = field(default_factory=dict)
    image_artifacts_by_call: dict[tuple[str, str, str], dict] = field(default_factory=dict)
    initial_yield_time_ms: int = 30000
    native_vm: Any = None
    native_ready: asyncio.Event = field(default_factory=asyncio.Event)
    native_initial_done: asyncio.Event = field(default_factory=asyncio.Event)
    native_terminal_status: str = "running"
    native_host_duration_ns: int | None = None


class CodeExecutionRuntime:
    def __init__(self, *, context: ContextBuilder, state: AgentState,
                 tool_context: ToolExecutionContext, permission_checker: PermissionChecker, skill_manager: Any,
                 turn_kernel: TurnKernel):
        self.context = context
        self.state = state
        self.tool_context = tool_context
        self.permission_checker = permission_checker
        self.skill_manager = skill_manager
        self.kernel = turn_kernel
        self.cells: dict[str, CodeCell] = {}
        self._by_call: dict[str, str] = {}
        self.store = tool_context.run_context.code_store
        self.store.runtimes.add(self)
        self._closed = False

    def pending_tasks(self) -> set[asyncio.Task]:
        current = asyncio.current_task()
        return {task for task in (
            *(cell.task for cell in self.cells.values() if cell.task is not None),
            *self.tool_context.pending_cleanup_tasks,
            *self.tool_context.cleanup_tasks_by_call.values(),
        ) if task is not current and not task.done()}

    def finish_turn(self) -> None:
        self._closed = True

    def _policy(self, registry: ToolRegistry, base: ToolsetPolicy, requested=()) -> ToolsetPolicy:
        loaded = {registry.get_tool_spec(name).policy_identity or name
                  for name in requested if name in self.state.loaded_deferred_tools and registry.get_tool(name) is not None
                  and base.is_available(registry.get_tool_spec(name))}
        return replace(base, enabled_tools=base.enabled_tools | loaded, code_mode_enabled=True, nested_surface=True).with_disabled_tools(self.state.disabled_tools | CODE_TOOLS)

    async def execute(
        self,
        code: str,
        parent: ToolExecutionContext,
        *,
        yield_time_ms: int,
        max_output_tokens: int = 10000,
        tool_name: str = "tool_exec",
    ) -> ToolResult:
        if self._closed:
            return ToolResult("This turn's code runtime has closed.", is_error=True, status="cancelled")
        cell_id = self._by_call.get(parent.tool_call_id)
        if cell_id is None:
            if tool_name != "exec" and sum(cell.status == "running" for cell in self.store.cells.values()) >= 4:
                wait_name = "wait" if tool_name == "exec" else "tool_wait"
                return ToolResult(f"Four code cells are active. Use {wait_name} to finish or stop one before starting another.", is_error=True, status="blocked")
            registry = parent.tool_registry
            base_policy = parent.metadata[ACTIVE_TOOLSET_POLICY_METADATA_KEY]
            policy = self._policy(registry, base_policy)
            schemas = registry.get_schemas(permission_checker=self.permission_checker, permission_context=self.tool_context.permission,
                toolset_policy=replace(policy, include_deferred_directly=True))
            model = parent.model_execution
            description_first = model is not None and model.config.feature_flags.enabled("code_mode_tool_description_first")
            from backend.tools.source_code_mode import (
                namespace_prefixes, raw_tool_name, runtime_tool_description, select_nested_schemas,
            )
            source_native = tool_name == "exec"
            prefixes = namespace_prefixes(policy, registry) if source_native else {}
            if source_native:
                # spec_plan.rs resolves JS collisions in registration order. execute_handler.rs
                # then sorts by the flattened external name, before the host normalizes it.
                registration_order = {tool.name: index for index, tool in enumerate(registry.get_tools())}
                registered = sorted(schemas, key=lambda schema: registration_order[schema["function"]["name"]])
                schemas = sorted(select_nested_schemas(registered), key=raw_tool_name)
            # Desktop 49173, core/src/tools/code_mode/tool_definitions.rs: prepare_code_mode_tool_definitions
            # drops both schemas after rendering the native declaration. The registry retains the originals.
            catalog = [{"name": schema["function"]["name"],
                        "description": runtime_tool_description(schema, policy, prefixes=prefixes) if source_native
                            else code_mode_tool_description(schema, tool_description_first=description_first),
                        **({} if source_native else {"parameters": schema["function"]["parameters"]}),
                        "public_name": raw_tool_name(schema) if source_native else code_mode_tool_name(schema),
                        **({"namespace": None if source_native and schema["_minicode_namespace"].get("top_level")
                            else schema["_minicode_namespace"]["name"],
                            "namespace_tool_name": schema["_minicode_namespace"]["tool_name"]}
                           if isinstance(schema.get("_minicode_namespace"), dict)
                           and schema["_minicode_namespace"].get("name")
                           and schema["_minicode_namespace"].get("tool_name")
                           else {}),
                        **({"output_schema": schema["_minicode_output_schema"]}
                           if not source_native and "_minicode_output_schema" in schema else {}),
                        **({"freeform": schema["_minicode_freeform"]} if "_minicode_freeform" in schema else {})} for schema in schemas]
            if not source_native:
                winners = {}
                for entry in catalog:
                    winners.setdefault(entry["public_name"], entry)
                catalog = list(winners.values())
            names = frozenset(entry["name"] for entry in catalog)
            cell_id = "cell_" + uuid4().hex
            cell = CodeCell(cell_id, parent, code, names, catalog, registry, base_policy,
                max_output_tokens=max_output_tokens, tool_name=tool_name, initial_yield_time_ms=yield_time_ms)
            self.cells[cell_id] = cell
            self.store.cells[cell_id] = cell
            self._by_call[parent.tool_call_id] = cell_id
            cell.task = asyncio.create_task(self._run(cell), name=f"code:{cell_id}")
            if parent.run_context.retain_model is not None:
                parent.run_context.retain_model(parent.llm, cell.task)
        else:
            cell = self.cells[cell_id]
            if cell.code != code:
                return ToolResult("The original code for this invocation cannot be replaced.", is_error=True, status="failed")
        return await self.wait(cell_id, yield_time_ms=yield_time_ms)

    async def wait(self, cell_id: str, *, yield_time_ms: int, terminate: bool = False,
                   native_wait: bool = False) -> ToolResult:
        started = time.monotonic()
        live_cell = self.store.cells.get(cell_id)
        cell = live_cell or self.store.receipts.get(cell_id)
        if cell is None and not native_wait:
            previous = [{"tool": record.tool_name, "status": record.status, "output": record.tool_output,
                         "artifact_id": record.artifact_id, "request_digest": record.request_digest}
                        for record in self.state.tool_calls if record.call_source.get("cell_id") == cell_id]
            report = {"cell_id": cell_id, "status": "unavailable", "completed_tools": previous,
                "error": "The live JavaScript cell is unavailable after this runtime ended or restarted. Do not blindly rerun writes; inspect recorded outcomes and current workspace state."}
            await self.store.elicitations.wait_until_clear(self.tool_context.cancel_event)
            return ToolResult(json.dumps(report, ensure_ascii=False), is_error=True, status="failed", error_kind="code_cell_unavailable",
                              runtime_metadata={"code_cell": report})
        running = cell is not None and cell.status == "running"
        termination = None
        if terminate and running:
            capture = (native_wait and cell.tool_name == "exec" and cell.native_vm is not None
                and not cell.cancel.is_set() and not cell.task.cancelling())
            with (cell.native_vm.collect_termination() if capture else nullcontext()) as termination:
                cell.terminated = True
                cell.cancel.set()
                if not cell.task.cancelling():
                    cell.task.cancel()
                await asyncio.gather(cell.task, return_exceptions=True)
        elif running and cell.tool_name == "exec":
            await self._wait_native(cell, yield_time_ms)
            if cell.native_terminal_status != "running" and cell.task is not asyncio.current_task():
                await asyncio.shield(cell.task)
        elif running and not cell.output_segments and yield_time_ms > 0:
            steer_ctx = (
                self.kernel.steer_wake_event()
                if self.kernel is not None and hasattr(self.kernel, "steer_wake_event")
                else nullcontext(None)
            )
            with steer_ctx as steer_event:
                if steer_event is None or not steer_event.is_set():
                    waiter = asyncio.create_task(cell.changed.wait())
                    steer_waiter = asyncio.create_task(steer_event.wait()) if steer_event is not None else None
                    wait_set = {cell.task, waiter}
                    if steer_waiter is not None:
                        wait_set.add(steer_waiter)
                    try:
                        await asyncio.wait(wait_set, timeout=yield_time_ms / 1000, return_when=asyncio.FIRST_COMPLETED)
                    finally:
                        waiter.cancel()
                        if steer_waiter is not None:
                            steer_waiter.cancel()
                        await asyncio.gather(
                            waiter,
                            *([steer_waiter] if steer_waiter is not None else []),
                            return_exceptions=True,
                        )
        await self.store.elicitations.wait_until_clear(self.tool_context.cancel_event)
        # Codex 49173, code-mode-runtime/src/service.rs::begin_wait and terminate.
        # A final observation is collectible exactly once, including across turns.
        # Claim it after the last await so two waiters cannot consume the same result.
        if cell is not None and cell.tool_name == "exec" and cell.status != "running":
            cell_id = cell.id  # the host assigns its own id after exec starts
            receipt = self.store.receipts.get(cell_id)
            if receipt is None or receipt.output is not cell.output:
                cell = None
            else:
                del self.store.receipts[cell_id]
                # An earlier host observation can already be buffered when
                # cell_actor::finish_termination drains the remaining output.
                # Both belong only to the active, explicit terminate request.
                cancelled = self.tool_context.cancel_event
                if cell.status == "cancelled" and (
                    termination is None or (cancelled is not None and cancelled.is_set())
                ):
                    cell.output_segments.clear()
                    cell.output.clear()
                elif termination:
                    self._apply_native_outcome(cell, termination)
        if cell is None:
            cell = CodeCellReceipt(cell_id, "failed", f"exec cell {cell_id} not found", [], 0, tool_name="exec")
        # Completed receipts share these buffers with the originating cell;
        # consuming them in either turn must not replay the same output twice.
        if cell.output_segments and not terminate and cell.status == "running":
            output = cell.output_segments.pop(0)
            reported_status = "running"
            if live_cell is not None and not live_cell.output_segments:
                live_cell.changed.clear()
        else:
            output = []
            if cell.output_segments:
                for segment in cell.output_segments:
                    output.extend(segment)
                cell.output_segments.clear()
            output.extend(cell.output)
            cell.output.clear()
            reported_status = cell.status
            if live_cell is not None:
                live_cell.changed.clear()
        images = selected_media(output, "image")
        audios = selected_media(output, "audio")
        text = [item["text"] for item in output if item["kind"] == "text"]
        text_sources = [item.get("tool_call_ids", item.get("tool_call_id", "")) for item in output if item["kind"] == "text"]
        report = {"cell_id": cell.id, "status": reported_status, "output": text,
                              "output_tool_call_ids": text_sources,
                              **({"error": cell.error} if reported_status != "running" and cell.error else {}),
                              "image_count": len(images), "audio_count": len(audios),
                              **({"discarded_unawaited_tool_calls": cell.discarded_calls} if reported_status != "running" and cell.discarded_calls else {})}
        if live_cell is not None and reported_status == "running":
            report["pending_tools"] = list(live_cell.pending_tools.values())
        native = native_content_items(output, cell.error if reported_status == "failed" else "")
        native_status = f"Script running with cell ID {cell.id}" if reported_status == "running" else "Script terminated" if reported_status == "cancelled" else "Script failed" if reported_status == "failed" else "Script completed"
        return ToolResult(json.dumps(report, ensure_ascii=False), images=images, audios=audios, code_mode_output=native, is_error=reported_status in {"failed", "cancelled"},
                          status="cancelled" if reported_status == "cancelled" else "failed" if reported_status == "failed" else "success",
                          display_summary="Script yielded" if reported_status == "running" else f"Script {reported_status}",
                          runtime_metadata={"code_cell": report,
                            "code_mode_status": native_status, "code_mode_wall_time_seconds":
                                cell.native_host_duration_ns / 1_000_000_000 if cell.tool_name == "exec"
                                and cell.native_host_duration_ns is not None else time.monotonic() - started,
                            "code_mode_raw_output": deepcopy(native)})

    async def _wait_native(self, cell, yield_time_ms):
        initial = not cell.native_initial_done.is_set()
        if not initial and cell.output_segments:
            return
        steer_ctx = (self.kernel.steer_wake_event()
            if self.kernel is not None and hasattr(self.kernel, "steer_wake_event") else nullcontext(None))
        with steer_ctx as steer_event:
            changed = cell.native_initial_done if initial else cell.changed
            waiter = asyncio.create_task(changed.wait())
            steer_waiter = asyncio.create_task(steer_event.wait()) if steer_event is not None else None
            waiting = {waiter, cell.task}
            if steer_waiter is not None:
                waiting.add(steer_waiter)
            timeout_ms = yield_time_ms + (1000 if yield_time_ms >= 10000 else 0)
            try:
                done, _ = await asyncio.wait(waiting, timeout=None if initial else timeout_ms / 1000,
                    return_when=asyncio.FIRST_COMPLETED)
                preempted = steer_waiter is not None and steer_waiter in done
                if (preempted or not done) and not changed.is_set() and cell.native_terminal_status == "running":
                    await cell.native_ready.wait()
                    if cell.native_vm is not None:
                        await cell.native_vm.yield_observation(initial=initial)
                    await asyncio.wait({waiter, cell.task}, return_when=asyncio.FIRST_COMPLETED)
            finally:
                waiter.cancel()
                if steer_waiter is not None:
                    steer_waiter.cancel()
                await asyncio.gather(waiter, *([steer_waiter] if steer_waiter is not None else []), return_exceptions=True)

    def _deliver_notifications(self, cell: CodeCell, notifications: list[dict[str, Any]]) -> None:
        if not notifications:
            return
        target_context = None
        if not self._closed and self.context is not None:
            target_context = self.context
        else:
            for runtime in tuple(self.store.runtimes):
                if not runtime._closed and runtime.context is not None:
                    target_context = runtime.context
                    break
        if target_context is None:
            return
        for note in notifications:
            text = str(note.get("text") or "")
            if not text.strip():
                continue
            target_context.append_code_mode_notification(
                tool_call_id=cell.parent.tool_call_id,
                cell_id=cell.id,
                text=text,
                tool_name=cell.tool_name,
                max_output_tokens=cell.max_output_tokens,
            )

    async def _emit(self, cell: CodeCell, event: AgentEvent, source: ToolCallSource) -> None:
        await publish_tool_event(self.tool_context.run_context, event, source)

    async def _dispatch(self, cell: CodeCell, requests: list[dict], *, reply_sink=None) -> None:
        async def deliver(reply):
            if reply_sink is not None:
                await reply_sink(reply)
            else:
                await cell.replies.put(reply)
        # Bound submitted batches as well as executing calls. Otherwise a large
        # Promise.all can retain thousands of completed, full-sized results.
        for start in range(0, len(requests), 10):
            if cell.cancel.is_set():
                raise asyncio.CancelledError
            self.kernel.refresh_live_permission_context()
            batch = requests[start:start + 10]
            calls, sources, request_ids = [], {}, {}
            for request in batch:
                call_id = "code_" + uuid4().hex
                calls.append(ToolCallEvent(id=call_id, name=request["name"], arguments=request["args"]))
                cell.pending_tools[call_id] = request["name"]
                request_ids[call_id] = request["id"]
                sources[call_id] = ToolCallSource("code_mode", cell.parent.tool_call_id, cell.id,
                    str(request.get("runtime_tool_call_id", request["id"])))
            results: dict[str, ToolResult] = {}
            def receive(call, result):
                results[call.id] = result
            async def emit_event(kind, data):
                call_id = str(data.get("tool_call_id") or data.get("step_id") or data.get("id") or "")
                source = sources.get(call_id, ToolCallSource("code_mode", cell.parent.tool_call_id, cell.id))
                await self._emit(cell, AgentEvent(kind, dict(data)), source)
            policy = self._policy(cell.registry, cell.policy, (request["name"] for request in batch)).with_availability_filter(
                tools=(cell.registry.get_tool_spec(name).policy_identity or name for name in cell.allowed_names))
            nested = replace(self.tool_context, call_sources=sources, iteration_id=cell.parent.iteration_id,
                model_execution=cell.parent.model_execution, llm=cell.parent.llm,
                cancel_event=cell.cancel, result_sink=receive, emit_event=emit_event,
                tool_registry=cell.registry,
                metadata={**cell.parent.metadata, ACTIVE_TOOLSET_POLICY_METADATA_KEY: policy,
                    "_native_code_mode": cell.tool_name == "exec"})
            runner = ToolBatchRunner(ctx=self.context, state=self.state, tool_registry=cell.registry,
                permission_checker=self.permission_checker, approval_handler=nested.approval_handler, skill_manager=self.skill_manager,
                permission_context=nested.permission, tool_ctx=nested)
            async with aclosing(runner.run(calls)) as events:
                async for event in events:
                    call_id = str(event.data.get("id") or event.data.get("tool_call_id") or event.data.get("step_id") or "")
                    source = sources.get(call_id, ToolCallSource("code_mode", cell.parent.tool_call_id, cell.id))
                    await self._emit(cell, event, source)
                    if event.type == "tool_result":
                        operation = cell.pending_tools.pop(call_id)
                        result = results.pop(call_id)
                        post_output = result.post_tool_use_output
                        if post_output is not None and post_output.should_block:
                            await deliver({"id": request_ids[call_id], "error": post_output.feedback,
                                "tool_call_id": call_id})
                            continue
                        value = {item.name: getattr(result, item.name) for item in fields(result) if item.name not in {"runtime_metadata", "mcp_result", "code_mode_output", "native_tool_output", "tool_call_outcome", "post_tool_use_output", "external_context"}}
                        if result.images:
                            value["images"] = []
                            for image in result.images:
                                artifact_id = image.get("artifact_id") or (result.artifact_id if len(result.images) == 1 else None)
                                if not artifact_id and result.result_kind == "image_generation":
                                    artifact_id = await to_thread_cancel_safe(nested.artifact_store.save, image["data"],
                                        source=operation, type="image", media_type=image["media_type"],
                                        conversation_id=nested.conversation_id, workspace_root=artifact_owner_workspace_root(nested))
                                value["images"].append({**image, "image_url": f"data:{image['media_type']};base64,{image['data']}", **({"artifact_id": artifact_id} if artifact_id else {})})
                                if artifact_id:
                                    ownership = {
                                        "source": "image_generation" if result.result_kind == "image_generation" else "tool",
                                        "tool_call_id": call_id, "call_source": asdict(source), "operation": operation,
                                    }
                                    cell.image_artifacts[(artifact_id, image["media_type"], image["data"])] = ownership
                                    cell.image_artifacts_by_call[(call_id, image["media_type"], image["data"])] = {
                                        **ownership,
                                        "artifact_id": artifact_id,
                                    }
                        if result.audios:
                            value["audios"] = [{**audio, "audio_url": f"data:{audio['media_type']};base64,{audio['data']}"} for audio in result.audios]
                        if result.mcp_result is not None:
                            value = deepcopy(result.mcp_result)
                        code_mode_result = result.runtime_metadata.get("code_mode_result")
                        if isinstance(code_mode_result, CodeModeToolResult):
                            # Source default false: MCP tag becomes Json; full value survives.
                            # Current pinned V1 host consumes the JSON value, without typed tags.
                            value = deepcopy(code_mode_result.into_json())
                        elif not result.is_error and "code_mode_result" in result.runtime_metadata:
                            value = deepcopy(result.runtime_metadata["code_mode_result"])
                        await deliver({"id": request_ids[call_id], "value": value, "tool_call_id": call_id})

    def _apply_native_outcome(self, cell, outcome):
        kind, response = next(iter(outcome.items()))
        cell.native_host_duration_ns = response["code_mode_host_duration_ns"]
        for raw in response["content_items"]:
            item_kind = {"input_text": "text", "input_image": "image", "input_audio": "audio"}[raw["type"]]
            item = {"kind": item_kind, **{key: value for key, value in raw.items() if key != "type"}}
            if item_kind == "image":
                item.setdefault("detail", "high")
                pixels = selected_media([item], "image")
                if pixels:
                    matches = [(artifact, ownership) for (artifact, media_type, data), ownership in cell.image_artifacts.items()
                        if (media_type, data) == (pixels[0]["media_type"], pixels[0]["data"])]
                    if len(matches) == 1:
                        artifact, ownership = matches[0]
                        item.update(ownership, artifact_id=artifact)
            cell.output.append(item)
        if kind == "Yielded":
            cell.output_segments.append(list(cell.output))
            cell.output.clear()
        elif kind == "Terminated":
            cell.native_terminal_status = "cancelled"
        elif kind == "Result":
            cell.error = response.get("error_text") or ""
            cell.native_terminal_status = "failed" if cell.error else "completed"
        cell.changed.set()

    async def _run_native(self, cell):
        vm = None
        terminal_status = "failed"
        try:
            async def invoke(request, sink):
                await self._dispatch(cell, [request], reply_sink=sink)
            def started(source_cell_id):
                self.cells.pop(cell.id, None)
                self.store.cells.pop(cell.id, None)
                cell.id = source_cell_id
                self.cells[cell.id] = cell
                self.store.cells[cell.id] = cell
                self._by_call[cell.parent.tool_call_id] = cell.id
            vm = self.store.create_native_cell(invoke=invoke,
                notify=lambda text: self._deliver_notifications(cell, [{"text": text}]), started=started)
            cell.native_vm = vm
            cell.native_ready.set()
            outcome = await vm.execute(code=cell.code, catalog=cell.catalog, tool_call_id=cell.parent.tool_call_id,
                yield_time_ms=cell.initial_yield_time_ms, max_output_tokens=cell.max_output_tokens)
            self._apply_native_outcome(cell, outcome)
            cell.native_initial_done.set()
            while cell.native_terminal_status == "running":
                self._apply_native_outcome(cell, await vm.observe(SOURCE_WAIT_YIELD_TIME_MS))
            terminal_status = cell.native_terminal_status
        except asyncio.CancelledError:
            cell.terminated = True
            terminal_status = "cancelled"
            raise
        except Exception as error:
            cell.error = f"{type(error).__name__}: {error}"
        finally:
            cell.native_ready.set()
            cell.native_initial_done.set()
            cell.cancel.set()
            delegate_tasks = list(vm.delegates.values()) if vm is not None else []
            if vm is not None:
                try:
                    await vm.aclose()
                except Exception as error:
                    terminal_status = "failed"
                    cell.error = f"{cell.error}\nCode host cleanup: {error}".strip()
            receipt = await cancel_and_drain_receipt(delegate_tasks, timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="native code cell tools", owner=self.tool_context.pending_cleanup_tasks)
            if receipt.pending:
                terminal_status = "failed"
                cell.error = "Nested tool cleanup remains pending; inspect execution evidence before retrying."
            cell.image_artifacts.clear()
            cell.image_artifacts_by_call.clear()
            if cell.terminated:
                terminal_status = "cancelled"
            cell.status = terminal_status
            self.store.receipts[cell.id] = CodeCellReceipt(
                cell.id, cell.status, cell.error, cell.output, cell.discarded_calls, cell.output_segments,
                tool_name=cell.tool_name, native_host_duration_ns=cell.native_host_duration_ns)
            self.store.cells.pop(cell.id, None)
            cell.changed.set()

    async def _run(self, cell: CodeCell) -> None:
        if cell.tool_name == "exec":
            await self._run_native(cell)
            return
        vm = None
        host_failure = None
        jobs: set[asyncio.Task] = set()
        timers: dict[str, asyncio.Task] = {}
        terminal_status = "failed"
        vm_completed = False
        pending_store_writes: dict[str, Any] = {}
        async def timer(request):
            await asyncio.sleep(request["delay"] / 1000)
            await cell.replies.put({"id": request["id"], "timer": True})
        try:
            vm = self.store.create_vm()
            packet = await vm.step("start", {"code": cell.code, "tools": cell.catalog,
                "storage": dict(self.store.values), "native_source": cell.tool_name == "exec"})
            host_failure = asyncio.create_task(vm.wait_failure(), name=f"code-host-failure:{cell.id}")
            while True:
                # image() can forward a leaf artifact, but script-created IDs
                # are not provenance. Retain only this cell's original bytes.
                self._deliver_notifications(cell, packet.get("notifications") or [])
                yield_seen = False
                for raw_item in packet["output"]:
                    if raw_item.get("kind") == "yield":
                        cell.output_segments.append(list(cell.output))
                        cell.output.clear()
                        yield_seen = True
                        continue
                    item = normalize_runtime_item(raw_item)
                    if item["kind"] == "image":
                        pixels = selected_media([item], "image")
                        selected_as_generated = item.get("source") == "image_generation"
                        if item.get("artifact_id"):
                            ownership = cell.image_artifacts.get((item["artifact_id"], pixels[0]["media_type"], pixels[0]["data"])) if pixels else None
                            if ownership is None:
                                item.pop("artifact_id")
                            else:
                                item.update(ownership)
                                if selected_as_generated:
                                    item["source"] = "image_generation"
                        elif raw_item.get("tool_call_id") and pixels:
                            ownership = cell.image_artifacts_by_call.get((str(raw_item["tool_call_id"]), pixels[0]["media_type"], pixels[0]["data"]))
                            if ownership is not None:
                                item.update(ownership)
                                if selected_as_generated:
                                    item["source"] = "image_generation"
                    cell.output.append(item)
                if yield_seen or packet["yielded"]:
                    cell.changed.set()
                if packet["done"]:
                    vm_completed = True
                    terminal_status = "failed" if packet["error"] else "completed"
                    cell.error = packet["error"]
                    cell.discarded_calls = packet["pending_tools"]
                    for update in packet.get("updates") or ():
                        pending_store_writes[update["key"]] = update["value"]
                    break
                tool_requests = [request for request in packet["requests"] if request["kind"] == "tool"]
                if tool_requests:
                    jobs.add(asyncio.create_task(self._dispatch(cell, tool_requests)))
                for request in packet["requests"]:
                    if request["kind"] == "timer":
                        timers[request["id"]] = asyncio.create_task(timer(request))
                    elif request["kind"] == "cancel_timer" and request["id"] in timers:
                        cancelled_timer = timers.pop(request["id"])
                        cancelled_timer.cancel()
                        await asyncio.gather(cancelled_timer, return_exceptions=True)
                for task in list(jobs):
                    if task.done():
                        task.result()
                        jobs.remove(task)
                for timer_id, task in list(timers.items()):
                    if task.done():
                        task.result()
                        del timers[timer_id]
                if packet["more_jobs"]:
                    packet = await vm.step()
                    continue
                if cell.replies.empty():
                    active = {task for task in jobs | set(timers.values()) if not task.done()}
                    if not active:
                        raise RuntimeError("Script has an unresolved promise with no pending tool, timer or microtask.")
                    waiting = asyncio.create_task(cell.replies.get())
                    try:
                        done, _ = await asyncio.wait(active | {waiting, host_failure}, return_when=asyncio.FIRST_COMPLETED)
                        if host_failure in done:
                            host_failure.result()
                        if waiting in done:
                            replies = [waiting.result()]
                        else:
                            for task in done:
                                task.result()
                            replies = []
                    finally:
                        waiting.cancel()
                        await asyncio.gather(waiting, return_exceptions=True)
                else:
                    replies = []
                while not cell.replies.empty():
                    replies.append(cell.replies.get_nowait())
                packet = await vm.step("deliver", replies)
        except asyncio.CancelledError:
            cell.terminated = True
            terminal_status = "cancelled"
            cell.error = "Script cancelled; inspect nested tool outcomes before retrying writes."
            raise
        except Exception as error:
            terminal_status = "failed"
            cell.error = f"{type(error).__name__}: {error}"
        finally:
            cell.cancel.set()
            if host_failure is not None:
                host_failure.cancel()
                await asyncio.gather(host_failure, return_exceptions=True)
            try:
                receipt = await cancel_and_drain_receipt(list(jobs | set(timers.values())), timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                    label="code cell tools and timers", owner=self.tool_context.pending_cleanup_tasks)
                if receipt.pending:
                    terminal_status = "failed"
                    cell.error = "Nested tool cleanup remains pending; inspect execution evidence before retrying."
            finally:
                if vm is not None:
                    try:
                        await vm.aclose()
                    except Exception as error:
                        terminal_status = "failed"
                        cell.error = f"{cell.error}\nCode host cleanup: {error}".strip()
                cell.image_artifacts.clear()
                if cell.terminated:
                    terminal_status = "cancelled"
                elif vm_completed and pending_store_writes and terminal_status != "cancelled":
                    try:
                        self.store.commit_writes(pending_store_writes)
                    except Exception as error:
                        terminal_status = "failed"
                        cell.error = f"{type(error).__name__}: {error}"
                cell.status = terminal_status
                self.store.receipts[cell.id] = CodeCellReceipt(
                    cell.id, cell.status, cell.error, cell.output, cell.discarded_calls, cell.output_segments
                )
                self.store.cells.pop(cell.id)
                cell.changed.set()

    async def aclose(self) -> bool:
        self._closed = True
        active = [cell for cell in self.cells.values() if cell.task is not None and not cell.task.done()]
        for cell in active:
            cell.terminated = True
            cell.cancel.set()
            if not cell.task.cancelling():
                cell.task.cancel()
        await asyncio.gather(*(cell.task for cell in active), return_exceptions=True)
        return bool(active)
