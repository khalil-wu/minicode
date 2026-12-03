"""Browser host requests owned by one admitted native CUA MCP invocation."""
from __future__ import annotations

import asyncio
from dataclasses import replace

from backend.agent.final_tool_request import FinalExecutableToolRequest
from backend.async_cleanup import retain_cleanup_task
from backend.tools.embedded_browser_service import CUA_BROWSER_ACTIONS, EmbeddedBrowserService


class CuaBrowserInvocation:
    def __init__(self, prepared_tool, context, arguments):
        final = context.final_tool_request if context is not None else None
        if (not isinstance(final, FinalExecutableToolRequest) or final.prepared_tool is not prepared_tool
                or context.tool_call_id != final.tool_call_id or not final.matches_arguments(arguments)):
            raise ValueError("CUA browser execution requires the originally authorized MCP invocation")
        self.prepared_tool = prepared_tool
        self.context = replace(context, metadata=dict(context.metadata))
        self.final_request = final
        self._service = None
        self._requests = set()
        self._closed = False
        self._finish_task = None

    @property
    def operation_records(self):
        return self._service.operation_records if self._service is not None else []

    @property
    def result_meta(self):
        # These fields are the native toolSurface schema. The controlled
        # embedded browser is IAB and supplies no external browser family.
        return {"codex/toolSurface": {"kind": "browserUse", "backend": "iab"}} if self._service is not None and self._service.used else {}

    @property
    def cleanup_receipt(self):
        execution = self._service.execution if self._service is not None else None
        return execution.receipt_for_call(self.final_request.tool_call_id) if execution is not None else {}

    async def wait_for_prior_cleanup(self):
        execution = self.context.run_context.browser_execution
        if execution is not None:
            await execution.wait_for_prior_cleanup(self.final_request.tool_call_id)

    async def request(self, method, params, *, cancellation):
        if self._closed:
            raise ConnectionError("The original CUA browser invocation has retired")
        self._requests.add(cancellation)
        if method not in {"setup", "execute"}:
            raise ValueError("Unsupported native CUA browser service method: " + str(method))
        if method == "setup" and params:
            raise ValueError("CUA browser setup uses the actual invocation owner and accepts no options")
        if method == "execute" and params.get("cdp_endpoint"):
            raise ValueError("Native CUA browser actions use the captured embedded browser; cdp_endpoint is unavailable")
        if self._service is None:
            self._service = EmbeddedBrowserService.configured()
        captured = await self._service.capture(self.context,
            {"action": "discover"} if method == "setup" else params,
            policy_identity="browser-use.operation", actions=CUA_BROWSER_ACTIONS)
        admitted = self._service.admit(captured, self.final_request, self.context,
            prepared_tool=self.prepared_tool, owns_arguments=False)
        result = await self._service.execute(admitted)
        if isinstance(result, dict) and result.get("ok") is False:
            status = str(result.get("status") or "").strip()
            reason = str(result.get("error") or "").strip() or "Browser action failed"
            message = f"[{status}] {reason}" if status and f"[{status}]" not in reason else reason
            if method != "execute" or status == "blocked":
                raise PermissionError(message)
            raise RuntimeError(message)
        if method == "execute":
            return result
        enabled = result["browserEnabled"]
        browser_type = str(result.get("browserType") or "iab").strip() or "iab"
        setup_payload = {
            "browserEnabled": enabled,
            "browser": result["browser"],
            "browserType": browser_type,
            "targets": result["targets"] if enabled else [],
            "actions": sorted(CUA_BROWSER_ACTIONS) if enabled else [],
        }
        if isinstance(result.get("apiSupportOverrides"), dict):
            setup_payload["apiSupportOverrides"] = dict(result["apiSupportOverrides"])
        if isinstance(result.get("disabledMemberIds"), list):
            setup_payload["disabledMemberIds"] = [str(item) for item in result["disabledMemberIds"]]
        return setup_payload

    async def finish(self):
        if self._finish_task is None:
            self._closed = True
            if self._service is None and not self._requests:
                return
            # A completed JS invocation cannot leave unawaited actions running
            # with a live owner. The dispatcher cancels its own scope, writes
            # the original response, and only then acknowledges handler exit.
            self._finish_task = asyncio.create_task(self._settle())
            retain_cleanup_task(self._finish_task, self.context.pending_cleanup_tasks)
            execution = self._service.execution if self._service is not None else None
            if execution is not None:
                execution.retain_call_cleanup(self._finish_task, self.final_request.tool_call_id)
        await asyncio.shield(self._finish_task)

    async def _settle(self):
        results = []
        observed = set()
        while requests := self._requests - observed:
            observed.update(requests)
            for request in requests:
                request.cancel()
            results.extend(await asyncio.gather(*(request.wait_finished() for request in requests), return_exceptions=True))
        execution = self._service.execution if self._service is not None else None
        if execution is not None:
            observed = set()
            while tasks := execution.cleanup_tasks_for_call(self.final_request.tool_call_id) - observed - {asyncio.current_task()}:
                observed.update(tasks)
                results.extend(await asyncio.gather(*(asyncio.shield(task) for task in tasks), return_exceptions=True))
            receipt = execution.receipt_for_call(self.final_request.tool_call_id)
            if receipt.get("pending"):
                resources = receipt.get("resources", [receipt])
                results.append(RuntimeError("Original CUA browser cleanup is not confirmed: " + ", ".join(
                    resource["resource_id"] for resource in resources if resource["pending"])))
        self._requests.clear()
        errors = [result for result in results if isinstance(result, BaseException)]
        if errors:
            raise BaseExceptionGroup("Owned CUA browser requests did not settle successfully", errors)


def cua_browser_invocation(prepared_tool, client, context, arguments):
    from backend.mcp.cua_repl import CuaReplMCPClient, SOURCE_PREFIX

    config = prepared_tool._approval_config
    if (not isinstance(client, CuaReplMCPClient) or not client.native
            or config is None or not config.source.startswith(SOURCE_PREFIX)
            or prepared_tool._tool_def.name != "js"
            or "browser" not in client._env.get("CUA_REPL_ENABLED_SURFACES", "").split(",")):
        return None
    return CuaBrowserInvocation(prepared_tool, context, arguments)
