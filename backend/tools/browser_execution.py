"""The captured agent turn which owns embedded-browser control and downloads."""

from __future__ import annotations

import asyncio
from uuid import uuid4

import httpx
from backend.tools.browser_support import BROWSER_OPERATION_SECONDS


class EmbeddedBrowserExecution:
    def __init__(self, turn_id: str):
        self.control_id = "browser_control_" + uuid4().hex
        self.turn_id = turn_id
        self.scopes = {}
        self.pending = set()
        self.receipts = {}
        self._call_operations = {}
        self._call_aggregates = {}
        self._cleanup_tasks = {}
        self._call_cleanup_tasks = {}

    def bind(self, endpoint: str, headers: dict, owner: dict) -> None:
        key = (endpoint, owner["conversation_id"], owner["window_instance_id"], owner["window_binding_token"], headers["authorization"])
        if key in self.scopes:
            # Capture can acquire the turn before it creates an operation.
            # Keep a prior real operation as the release owner after its
            # window binding retires; a later command replaces that id.
            owner = {**self.scopes[key][2], **owner}
        self.scopes[key] = (endpoint, headers, owner)

    async def run(self, operation):
        task = asyncio.current_task()
        self.pending.add(task)
        try:
            return await operation
        finally:
            self.pending.discard(task)

    def receipt_for_call(self, call_id: str) -> dict:
        receipts = [self.receipts[operation_id] for operation_id in self._call_operations.get(call_id, ())]
        if not receipts:
            return {}
        if len(receipts) == 1:
            return receipts[0]
        aggregate = self._call_aggregates.setdefault(call_id, {})
        aggregate.update(resource_kind="browser", resource_id=call_id, resources=receipts,
            requested=any(receipt.get("requested") for receipt in receipts),
            acknowledged=all(receipt.get("acknowledged") for receipt in receipts),
            completed=all(receipt["completed"] for receipt in receipts),
            pending=sum(receipt["pending"] for receipt in receipts),
            retry_safe=all(receipt["retry_safe"] for receipt in receipts),
            manual_recovery_required=any(receipt.get("manual_recovery_required") for receipt in receipts))
        return aggregate

    def record_receipt(self, context, operation_id: str, receipt: dict, *, after_deadline=False) -> None:
        call_id = context.tool_call_id
        operations = self._call_operations.setdefault(call_id, [])
        if operation_id not in operations:
            operations.append(operation_id)
        self.receipts[operation_id] = receipt
        aggregate = self.receipt_for_call(call_id)
        evidence = context.cleanup_receipts.setdefault(call_id, {})
        evidence.update(completed=aggregate["completed"], pending=aggregate["pending"],
            retry_safe=aggregate["retry_safe"], resource_cleanup=aggregate)
        if after_deadline and aggregate["completed"]:
            evidence["cleanup_completed_after_deadline"] = True

    def cleanup_tasks_for_call(self, call_id: str) -> set[asyncio.Task]:
        return {task for operation_id in self._call_operations.get(call_id, ())
            for task in self._cleanup_tasks.get(operation_id, ())} | self._call_cleanup_tasks.get(call_id, set())

    def retain_call_cleanup(self, task: asyncio.Task, call_id: str) -> None:
        self.pending.add(task)
        self._call_cleanup_tasks.setdefault(call_id, set()).add(task)
        task.add_done_callback(self.pending.discard)

    async def wait_for_prior_cleanup(self, call_id: str) -> None:
        results = []
        observed = set()
        while tasks := {task for previous in self._call_operations.keys() | self._call_cleanup_tasks.keys()
                if previous != call_id for task in self.cleanup_tasks_for_call(previous)} - observed:
            observed.update(tasks)
            results.extend(await asyncio.gather(*(asyncio.shield(task) for task in tasks), return_exceptions=True))
        unconfirmed = [operation_id for previous, operations in self._call_operations.items() if previous != call_id
            for operation_id in operations if self.receipts[operation_id]["pending"]]
        if unconfirmed:
            results.append(RuntimeError("Original browser cleanup is not confirmed: " + ", ".join(unconfirmed)))
        errors = [result for result in results if isinstance(result, BaseException)]
        if errors:
            raise BaseExceptionGroup("Prior browser operations did not settle successfully", errors)

    def retain(self, task: asyncio.Task, operation_id: str, receipt: dict) -> None:
        self.receipts[operation_id] = receipt
        self.pending.add(task)
        self._cleanup_tasks.setdefault(operation_id, set()).add(task)
        task.add_done_callback(self.pending.discard)

    async def finish_after(self, consumers: tuple[asyncio.Task, ...]) -> None:
        results = []
        observed = set()
        while pending := {task for task in (*consumers, *self.pending,
                *(task for tasks in self._cleanup_tasks.values() for task in tasks),
                *(task for tasks in self._call_cleanup_tasks.values() for task in tasks))} - observed - {asyncio.current_task()}:
            observed.update(pending)
            results.extend(await asyncio.gather(*(asyncio.shield(task) for task in pending), return_exceptions=True))
        unconfirmed = [operation_id for operation_id, receipt in self.receipts.items() if receipt["pending"]]
        if unconfirmed:
            results.append(RuntimeError("Original browser cleanup is not confirmed: " + ", ".join(unconfirmed)))
        errors = [result for result in results if isinstance(result, BaseException)
            and not isinstance(result, asyncio.CancelledError)]
        if errors:
            raise BaseExceptionGroup("Owned browser operations did not settle successfully", errors)
        release_errors: list[Exception] = []
        for endpoint, headers, owner in self.scopes.values():
            try:
                async with httpx.AsyncClient(timeout=BROWSER_OPERATION_SECONDS, follow_redirects=False, trust_env=False) as client:
                    response = await client.post(f"{endpoint.rstrip('/')}/v1/session-control", headers=headers,
                        json={**owner, "action": "release", "agent_control_id": self.control_id, "agent_turn_id": self.turn_id})
                    response.raise_for_status()
                    result = response.json()
                    if result["ok"] is not True:
                        raise RuntimeError(result["error"])
            except Exception as exc:
                release_errors.append(exc)
        if len(release_errors) == 1:
            raise release_errors[0]
        if release_errors:
            raise BaseExceptionGroup("Failed to release one or more browser control scopes", release_errors)
