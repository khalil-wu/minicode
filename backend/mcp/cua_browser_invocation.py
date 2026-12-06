"""Browser host requests owned by one admitted native CUA MCP invocation."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from dataclasses import replace
import json
from typing import Any
from urllib.parse import urlparse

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
        self._last_page_url: str | None = None
        self._web_mcp_calls: list[dict[str, Any]] = []

    @staticmethod
    def _valid_http_url(candidate: Any) -> str | None:
        if not isinstance(candidate, str):
            return None
        trimmed = candidate.strip()
        if not trimmed:
            return None
        parsed = urlparse(trimmed)
        if parsed.scheme in {"http", "https"} and parsed.netloc:
            return trimmed
        return None

    @staticmethod
    def _bounded_json_string(value: Any, *, max_chars: int = 8_192) -> tuple[str, bool]:
        try:
            encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)
        except Exception:
            encoded = str(value)
        if len(encoded) <= max_chars:
            return encoded, False
        return encoded[:max_chars], True

    def _record_browser_surface(self, params: Any, result: Any) -> None:
        action = str(params.get("action") or "").strip().lower() if isinstance(params, dict) else ""
        page_url = None
        if isinstance(result, dict):
            for key in ("pageUrl", "page_url", "url", "finalUrl", "final_url"):
                page_url = self._valid_http_url(result.get(key))
                if page_url is not None:
                    break
        if page_url is None and action in {"navigate", "create_tab"} and isinstance(params, dict):
            page_url = self._valid_http_url(params.get("url"))
        if page_url is not None:
            self._last_page_url = page_url
        if action in {"webmcp_list_tools", "webmcp_invoke_tool"} and len(self._web_mcp_calls) < 64:
            hostname = urlparse(self._last_page_url).hostname if self._last_page_url else None
            if isinstance(result, dict):
                raw_host = result.get("sourceHostname") or result.get("hostname")
                if isinstance(raw_host, str) and raw_host.strip():
                    hostname = raw_host.strip()
            call_entry: dict[str, Any] = {
                "kind": "listTools" if action == "webmcp_list_tools" else "invokeTool",
            }
            if hostname:
                call_entry["sourceHostname"] = hostname
            if action == "webmcp_invoke_tool" and isinstance(params, dict):
                name = str(params.get("name") or params.get("tool_name") or "").strip()
                if name:
                    call_entry["name"] = name
                raw_input = params.get("arguments") if "arguments" in params else params.get("input")
                if raw_input is not None:
                    input_json, input_truncated = self._bounded_json_string(raw_input)
                    call_entry["inputJson"] = input_json
                    call_entry["inputTruncated"] = input_truncated
            if isinstance(result, dict):
                title = result.get("title")
                if isinstance(title, str) and title.strip():
                    call_entry["title"] = title.strip()
                if isinstance(result.get("readOnlyHint"), bool):
                    call_entry["readOnlyHint"] = result["readOnlyHint"]
                raw_output = result.get("result") if "result" in result else result.get("tools") if "tools" in result else result
                output_json, output_truncated = self._bounded_json_string(raw_output)
                call_entry["outputJson"] = output_json
                call_entry["outputTruncated"] = output_truncated
            self._web_mcp_calls.append(call_entry)

    @property
    def operation_records(self):
        return self._service.operation_records if self._service is not None else []

    @property
    def result_meta(self):
        # These fields are the native toolSurface schema. The controlled
        # embedded browser is IAB and supplies no external browser family.
        if self._service is None or not self._service.used:
            return {}
        surface: dict[str, Any] = {"kind": "browserUse", "backend": "iab"}
        if self._last_page_url:
            surface["screenshot"] = {"pageUrl": self._last_page_url}
        if self._web_mcp_calls:
            surface["webMcpCalls"] = deepcopy(self._web_mcp_calls)
        meta: dict[str, Any] = {"codex/toolSurface": surface}
        if self._last_page_url:
            meta["browser_use"] = {"url": self._last_page_url}
        return meta

    @property
    def cleanup_receipt(self):
        execution = self._service.execution if self._service is not None else None
        return execution.receipt_for_call(self.final_request.tool_call_id) if execution is not None else {}

    async def wait_for_prior_cleanup(self):
        run_ctx = getattr(self.context, "run_context", None)
        execution = getattr(run_ctx, "browser_execution", None) if run_ctx is not None else None
        if execution is not None:
            await execution.wait_for_prior_cleanup(self.final_request.tool_call_id)

    async def request(self, method, params, *, cancellation):
        if self._closed:
            raise ConnectionError("The original CUA browser invocation has retired")
        add_done_cb = getattr(cancellation, "add_done_callback", None)
        if callable(add_done_cb):
            self._requests.add(cancellation)
            add_done_cb(lambda failure, _c=cancellation: self._requests.discard(_c) if failure is None else None)
        if method not in {"setup", "execute"}:
            raise ValueError("Unsupported native CUA browser service method: " + str(method))
        if method == "setup" and params:
            raise ValueError("CUA browser setup uses the actual invocation owner and accepts no options")
        if method == "execute":
            if not isinstance(params, dict):
                raise ValueError("Native CUA browser execute requires an object params payload")
            if params.get("cdp_endpoint"):
                raise ValueError("Native CUA browser actions use the captured embedded browser; cdp_endpoint is unavailable")
        if not callable(add_done_cb):
            self._requests.add(cancellation)
        try:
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
                self._record_browser_surface(params, result)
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
        finally:
            if not callable(add_done_cb):
                self._requests.discard(cancellation)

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
