"""Captured embedded-browser operations shared by legacy tools and native CUA.

An operation keeps its original arguments and desktop capture, while admission
binds it to the already-authorized tool invocation. This service never creates
another tool call or replaces the host's page, permission or cleanup owners.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
from contextvars import ContextVar
from dataclasses import dataclass, field, replace
import json
import os
from typing import Any
from urllib.parse import urlparse
from uuid import uuid4

import anyio
import httpx

from backend.agent.final_tool_request import FinalExecutableToolRequest, canonical_tool_request_digest
from backend.async_cleanup import retain_cleanup_task
from backend.tools.browser_execution import EmbeddedBrowserExecution
from backend.tools.browser_support import (
    BROWSER_OPERATION_SECONDS, DEFAULT_CDP_ENDPOINT, _endpoint_error,
    _is_workspace_html_target, _navigation_policy_error,
    _owned_preview_navigation_authorization, _resolved_navigation_url,
    _validate_float, _validate_int_range, browser_deadline,
    browser_remaining_seconds, browser_submission,
)

_browser_operation_timeout: ContextVar[asyncio.Timeout | None] = ContextVar("browser_operation_timeout", default=None)

BROWSER_READ_ACTIONS = {
    "discover",
    "list_targets",
    "screenshot",
    "get_url",
    "get_text",
    "get_html",
    "get_dom",
    "wait_for_element",
    "get_console_logs",
    "get_network_logs",
    "list_downloads",
    "history_search",
    "webmcp_list_tools",
}
BROWSER_PRIVATE_READ_ACTIONS = {
    "screenshot",
    "get_text",
    "get_html",
    "get_dom",
    "wait_for_element",
    "get_console_logs",
    "get_network_logs",
    "list_downloads",
    "history_search",
    "webmcp_list_tools",
}
BROWSER_WRITE_ACTIONS = {"create_tab", "close_tab", "navigate", "click", "type", "press_key", "scroll", "evaluate", "allow_download", "set_blob_download_origin",
    "wait_for_file_chooser", "upload_files", "cdp", "webmcp_invoke_tool"}
BROWSER_ACTIONS = BROWSER_READ_ACTIONS | BROWSER_WRITE_ACTIONS

def validate_browser_input(args: dict[str, Any] | None = None, *, actions=BROWSER_ACTIONS) -> str:
    payload = args or {}
    action = str(payload.get("action") or "").strip().lower()
    if action not in actions:
        return f"action must be one of: {', '.join(sorted(actions))}"
    endpoint_error = _endpoint_error(str(payload.get("cdp_endpoint") or DEFAULT_CDP_ENDPOINT))
    if endpoint_error:
        return endpoint_error

    wait_error = _validate_int_range(payload, "wait_ms", 0, 5000)
    if wait_error:
        return wait_error
    timeout_error = _validate_int_range(payload, "timeout_ms", 0, 30000)
    if timeout_error:
        return timeout_error
    max_chars_error = _validate_int_range(payload, "max_chars", 1, 200000)
    if max_chars_error:
        return max_chars_error

    if action == "create_tab":
        if str(payload.get("target_id") or "").strip():
            return "create_tab creates a new tab and does not accept target_id"
        raw_url = str(payload.get("url") or "").strip()
        if raw_url and raw_url != "about:blank":
            parsed = urlparse(raw_url)
            if parsed.scheme not in {"http", "https"} and not _is_workspace_html_target(raw_url):
                return (
                    "create_tab url must be about:blank, use http or https, or name a workspace HTML file "
                    "(that file is served over loopback automatically)."
                )
    elif action == "close_tab":
        if not str(payload.get("target_id") or "").strip():
            return "close_tab requires the original embedded target_id"
    elif action == "navigate":
        raw_url = str(payload.get("url") or "").strip()
        if not raw_url:
            return "Missing url for navigate"
        if raw_url != "about:blank":
            parsed = urlparse(raw_url)
            # A workspace HTML target (``file://`` URL or a plain path) is a
            # valid navigation request: ``execute`` serves it over loopback
            # first. Only a genuinely unusable scheme is rejected here.
            if parsed.scheme not in {"http", "https"} and not _is_workspace_html_target(raw_url):
                return (
                    "navigate url must use http or https, or name a workspace HTML file "
                    "(that file is served over loopback automatically)."
                )
    elif action == "allow_download":
        if not str(payload.get("target_id") or "").strip():
            return "allow_download requires the original embedded target_id"
        url = str(payload.get("url") or "")
        if not url or urlparse(url).scheme not in {"http", "https", "blob"}:
            return "allow_download requires an exact HTTP, HTTPS or blob URL"
    elif action == "set_blob_download_origin":
        if not str(payload.get("target_id") or "").strip():
            return "set_blob_download_origin requires the original embedded target_id"
        if payload.get("origin") is not None and (not isinstance(payload["origin"], str) or urlparse(payload["origin"]).scheme not in {"http", "https"}):
            return "set_blob_download_origin requires the original HTTP or HTTPS origin"
    elif action == "click":
        selector = str(payload.get("selector") or "").strip()
        has_xy = payload.get("x") not in (None, "") and payload.get("y") not in (None, "")
        if not selector and not has_xy:
            return "click requires selector or x/y coordinates"
        if has_xy:
            coord_error = _validate_float(payload, "x") or _validate_float(payload, "y")
            if coord_error:
                return coord_error
    elif action == "type":
        if payload.get("text") is None:
            return "Missing text for type"
    elif action == "press_key":
        if not str(payload.get("key") or "").strip():
            return "Missing key for press_key"
    elif action == "scroll":
        for key in ("delta_x", "delta_y"):
            if payload.get(key) not in (None, ""):
                coord_error = _validate_float(payload, key)
                if coord_error:
                    return coord_error
    elif action == "evaluate":
        if not str(payload.get("expression") or "").strip():
            return "Missing expression for evaluate"
    elif action == "wait_for_element":
        if not str(payload.get("selector") or "").strip():
            return "Missing selector for wait_for_element"
    elif action == "upload_files":
        if not str(payload.get("target_id") or "").strip() or not str(payload.get("file_chooser_id") or "").strip():
            return "upload_files requires the original target_id and file_chooser_id"
        files = payload.get("file_paths")
        if not isinstance(files, list) or not files or any(not isinstance(value, str) or not value.strip() for value in files):
            return "upload_files requires at least one file path"
    elif action == "cdp":
        if not str(payload.get("target_id") or "").strip() or not str(payload.get("method") or "").strip():
            return "cdp requires the original target_id and a method"
        if "params" in payload and not isinstance(payload["params"], dict):
            return "cdp params must be an object"
    elif action == "webmcp_invoke_tool":
        if not str(payload.get("target_id") or "").strip() or not str(payload.get("registration_id") or "").strip():
            return "webmcp_invoke_tool requires the original target_id and registration_id"
        if "input" not in payload:
            return "webmcp_invoke_tool requires input"
    return ""


# The initial CUA facade uses the existing public tab operations. Raw CDP and
# site tools have independent admission contracts and are not exposed by it.
CUA_BROWSER_ACTIONS = BROWSER_ACTIONS - {"cdp", "webmcp_list_tools", "webmcp_invoke_tool"}


def public_embedded_arguments(args) -> dict[str, Any]:
    return {key: value for key, value in args.items() if key not in {
        "cdp_endpoint", "navigation_authorization", "window_owner_id", "window_instance_id", "window_binding_token",
        "agent_control_id", "agent_turn_id", "conversation_id", "conversationId", "operation_id", "operation_timeout_ms",
        "browser_request_capture", "source_url", "controller_file_paths",
    }}


def embedded_browser_owner(context) -> dict[str, Any]:
    if context is None or not context.conversation_id:
        raise ValueError("Embedded browser commands require a conversation owner")
    metadata = context.metadata
    window_instance_id = str(metadata.get("window_instance_id") or "").strip()
    if not window_instance_id or not context.window_binding_token:
        raise ValueError("Embedded browser commands require an originating desktop window")
    if context.run_context is None:
        raise ValueError("Embedded browser commands require the original agent turn owner")
    if context.run_context.browser_execution is None:
        context.run_context.browser_execution = EmbeddedBrowserExecution(context.turn_id)
    execution = context.run_context.browser_execution
    return {"conversation_id": context.conversation_id, "window_instance_id": window_instance_id,
        "window_binding_token": context.window_binding_token, "agent_control_id": execution.control_id,
        "agent_turn_id": execution.turn_id,
        **({"window_owner_id": metadata["window_owner_id"]} if "window_owner_id" in metadata else {})}


def uncertain_browser_receipt(operation_id: str, reason: str) -> dict[str, Any]:
    return {"resource_kind": "browser", "resource_id": operation_id, "reason": reason,
        "requested": True, "acknowledged": False, "completed": False, "pending": 1,
        "manual_recovery_required": True, "retry_safe": False, "execution_outcome": "uncertain"}


def _operation_deadline(context, timeout=BROWSER_OPERATION_SECONDS):
    deadline = asyncio.get_running_loop().time() + timeout
    return min(deadline, context.deadline_monotonic) if context.deadline_monotonic is not None else deadline


@dataclass(frozen=True, slots=True)
class CapturedEmbeddedBrowserRequest:
    arguments_json: str
    arguments_digest: str
    policy_identity: str
    capture_json: str
    owner_json: str = field(repr=False)
    operation_id: str
    service: Any = field(repr=False, compare=False)
    execution: EmbeddedBrowserExecution = field(repr=False, compare=False)

    def argument_values(self):
        return json.loads(self.arguments_json)

    def capture_values(self):
        return json.loads(self.capture_json)

    def owner_values(self):
        return json.loads(self.owner_json)

    def captured_command(self):
        return json.loads(self.capture_values()["capture"]["body"])


@dataclass(frozen=True, slots=True)
class AdmittedEmbeddedBrowserRequest:
    captured: CapturedEmbeddedBrowserRequest
    final_request: FinalExecutableToolRequest
    context: Any = field(repr=False, compare=False)
    action_digest: str
    owns_arguments: bool


class EmbeddedBrowserService:
    def __init__(self, endpoint: str, token: str):
        self.endpoint = endpoint
        self.headers = {"authorization": f"Bearer {token}"}
        self._operations: dict[str, dict[str, Any]] = {}
        self.execution = None

    @classmethod
    def configured(cls):
        endpoint = str(os.environ.get("MINICODE_EMBEDDED_BROWSER_ENDPOINT") or "").strip()
        if not endpoint:
            raise ConnectionError("The MiniCode embedded browser bridge is unavailable")
        return cls(endpoint, str(os.environ.get("MINICODE_EMBEDDED_BROWSER_TOKEN") or ""))

    @property
    def used(self):
        return bool(self._operations)

    @property
    def operation_records(self):
        return deepcopy(list(self._operations.values()))

    async def capture(self, context, args, *, policy_identity="browser_control", actions=BROWSER_ACTIONS):
        # Detach all nested caller-owned arguments before the first await.
        arguments_json = json.dumps(args, ensure_ascii=False, allow_nan=False)
        arguments = json.loads(arguments_json)
        validation = validate_browser_input(arguments, actions=actions)
        if validation:
            raise ValueError(validation)
        if self.execution is not None and (context.run_context is None or context.run_context.browser_execution is not self.execution):
            raise ConnectionError("The original embedded browser turn owner has retired")
        owner = embedded_browser_owner(context)
        execution = context.run_context.browser_execution
        self.execution = execution
        owner_json = json.dumps(owner, ensure_ascii=False, allow_nan=False)
        await execution.wait_for_prior_cleanup(context.tool_call_id)
        if context.run_context.browser_execution is not execution:
            raise ConnectionError("The original embedded browser turn owner has retired")
        operation_id = "browser_" + uuid4().hex
        digest = canonical_tool_request_digest(policy_identity, arguments)
        record = {"operation_id": operation_id, "arguments": arguments, "arguments_digest": digest}
        self._operations[operation_id] = record
        payload = public_embedded_arguments(arguments)
        payload["action"] = str(arguments["action"]).strip().lower()
        payload.update(owner)
        # captureControlRequest may register control before refusing the page;
        # retain its scope before dispatch so turn cleanup still owns release.
        execution.bind(self.endpoint, self.headers, {key: owner[key]
            for key in ("conversation_id", "window_instance_id", "window_binding_token")})
        deadline = _operation_deadline(context)
        try:
            async with asyncio.timeout_at(deadline), httpx.AsyncClient(
                    timeout=BROWSER_OPERATION_SECONDS, follow_redirects=False, trust_env=False) as client:
                response = await client.post(f"{self.endpoint.rstrip('/')}/v1/capture", headers=self.headers, json=payload)
            result = response.json()
            if response.status_code >= 400 or result["ok"] is not True:
                raise ValueError(result.get("error") or f"Browser capture failed: HTTP {response.status_code}")
            record["capture"] = deepcopy(result)
            if payload["action"] == "upload_files":
                from backend.environments.manager import LocalEnvironment
                captured = json.loads(result["capture"]["body"])
                if captured["remoteHostId"] is not None or context.turn_environment is None or not isinstance(context.turn_environment.environment, LocalEnvironment):
                    raise ValueError("Browser uploads require the original local filesystem attachment on the desktop host; remote paths are not browser upload paths")
            return CapturedEmbeddedBrowserRequest(arguments_json, digest, policy_identity,
                json.dumps(result, ensure_ascii=False, allow_nan=False), owner_json, operation_id, self, execution)
        except httpx.HTTPError as error:
            record["capture_error"] = str(error)
            raise ConnectionError(f"The original Browser context is unavailable: {error}") from error
        except (Exception, asyncio.CancelledError) as error:
            record["capture_error"] = {"type": type(error).__name__, "message": str(error)}
            raise

    def admit(self, captured, final_request, context, *, prepared_tool, owns_arguments):
        if (captured.service is not self or context is None
                or not isinstance(final_request, FinalExecutableToolRequest)
                or context.final_tool_request is not final_request
                or final_request.prepared_tool is not prepared_tool
                or context.tool_call_id != final_request.tool_call_id):
            raise ValueError("Embedded browser execution requires the originally authorized prepared tool")
        if owns_arguments and not final_request.matches_arguments(captured.argument_values()):
            raise ValueError("The original Browser arguments changed after approval")
        owner = captured.owner_values()
        if (context.run_context is None or context.run_context.browser_execution is not captured.execution
                or context.conversation_id != owner["conversation_id"]
                or context.metadata.get("window_instance_id") != owner["window_instance_id"]
                or context.window_binding_token != owner["window_binding_token"]
                or context.turn_id != owner["agent_turn_id"]):
            raise ValueError("The original Browser conversation, window or turn owner changed after capture")
        action_digest = canonical_tool_request_digest("browser-use.operation", {
            "original_request_digest": final_request.digest, "operation_id": captured.operation_id,
            "arguments": captured.argument_values(), "capture": captured.capture_values()["capture"],
        })
        self._operations[captured.operation_id].update(
            parent_call_id=final_request.tool_call_id, parent_tool_name=final_request.tool_name,
            parent_request_digest=final_request.digest, action_digest=action_digest,
        )
        # The actual invocation remains the approval owner. Keep its original
        # window metadata detached while sharing the turn's cleanup owners.
        owned = replace(context, metadata=dict(context.metadata))
        return AdmittedEmbeddedBrowserRequest(captured, final_request, owned, action_digest, owns_arguments)

    @staticmethod
    async def _approve_subject(admitted, subject, command, *, request_id=None):
        from backend.tools.browser_approval import approve_browser_permission, approve_cua_browser_permission
        options = {"request_id": request_id} if request_id is not None else {}
        if admitted.owns_arguments:
            return await approve_browser_permission(admitted.context, subject, command, **options)
        return await approve_cua_browser_permission(admitted.context, subject, command,
            owner_tool_name=admitted.final_request.tool_name, action_digest=admitted.action_digest, **options)

    async def execute(self, admitted):
        captured = admitted.captured
        record = self._operations[captured.operation_id]
        try:
            result = await self._execute(admitted)
            record["result"] = result
            return result
        except (Exception, asyncio.CancelledError) as error:
            record["execution_error"] = {"type": type(error).__name__, "message": str(error)}
            raise

    async def _execute(self, admitted):
        captured = admitted.captured
        context = admitted.context
        original = captured.captured_command()
        if captured.capture_values()["decision"] == "deny":
            return {"ok": False, "status": "blocked", "error": "Browser Use permissions block this action."}
        try:
            for subject in original["subjects"]:
                if subject["decision"] == "ask" and not await self._approve_subject(
                        admitted, subject, original["command"]):
                    return {"ok": False, "status": "blocked", "error": f"Browser Use permission for {subject['resource']} was declined."}
        except PermissionError as error:
            return {"ok": False, "status": "blocked", "error": str(error)}
        args = captured.argument_values()
        action = str(args["action"]).strip().lower()
        timeout = BROWSER_OPERATION_SECONDS
        if action == "wait_for_element" and args.get("timeout_ms", 5000):
            # Reserve proportional outer transport headroom above the inner
            # element wait so a normal element-missing timeout returns cleanly
            # without racing or inflating short explicit deadlines.
            timeout_s = float(args.get("timeout_ms", 5000)) / 1000.0
            timeout = timeout_s + min(5.0, max(0.05, timeout_s * 0.25))
        deadline = _operation_deadline(context, timeout)
        submission = {"submitted": False, "mutates": action in BROWSER_WRITE_ACTIONS}
        deadline_token = browser_deadline.set(deadline)
        submission_token = browser_submission.set(submission)
        operation_timeout = asyncio.timeout_at(deadline)
        timeout_token = _browser_operation_timeout.set(operation_timeout)
        try:
            async with operation_timeout:
                return await captured.execution.run(self._execute_operation(admitted, args))
        except asyncio.CancelledError:
            raise
        except TimeoutError as error:
            receipt = getattr(error.__cause__, "cleanup_receipt", {})
            return {"ok": False, "status": "timeout",
                "error": f"Browser operation '{action}' timed out. Inspect the page before retrying any submitted action.",
                **({"cleanup_receipt": receipt} if receipt else {})}
        finally:
            _browser_operation_timeout.reset(timeout_token)
            browser_submission.reset(submission_token)
            browser_deadline.reset(deadline_token)

    async def _execute_operation(self, admitted, args):
        context = admitted.context
        action = str(args["action"]).strip().lower()
        if action == "navigate" or (action == "create_tab" and str(args.get("url") or "").strip()):
            raw_url = str(args.get("url") or "").strip()
            if raw_url != "about:blank":
                resolved_url, resolve_error = await _resolved_navigation_url(raw_url, context)
                if resolve_error:
                    return {"ok": False, "status": "failed", "error": resolve_error}
                args = {**args, "url": resolved_url}
                navigation_error = await _navigation_policy_error(resolved_url, context)
                if navigation_error:
                    return {"ok": False, "status": "blocked", "error_kind": "network_policy",
                        "error": (
                            "Browser navigation was blocked: this target is not an active preview owned by the current "
                            "session and conversation. Use the current URL of an active preview in this conversation, "
                            "or navigate to an HTML file using its workspace-relative path. "
                            "Do not guess a localhost port or bypass the private-network boundary. " + navigation_error
                        ),
                        "user_summary": "浏览器访问受限：目标不是当前会话正在运行的预览。请使用当前预览地址，或通过工作区相对路径打开 HTML 文件。",
                        "developer_detail": navigation_error, "recoverable": True, "projection": "error",
                        "model_observation": (
                            "Use the current URL of an active preview owned by this session and conversation, "
                            "or navigate to a workspace-relative HTML path."
                        )}
        self._operations[admitted.captured.operation_id]["execution_arguments"] = deepcopy(args)
        if action != "upload_files":
            return await self._execute_request(admitted, args)
        from backend.environments.manager import LocalEnvironment
        from backend.workspace.executor_service import ExecutorWorkspaceService
        if admitted.captured.captured_command()["remoteHostId"] is not None:
            return {"ok": False, "status": "failed", "error": "This browser runs on the desktop host; files in a remote host are not local browser upload paths"}
        async with ExecutorWorkspaceService(context) as service:
            if not isinstance(service.environment, LocalEnvironment):
                return {"ok": False, "status": "failed", "error": "Browser uploads require the original local filesystem attachment on the desktop host"}
            paths = []
            for value in args["file_paths"]:
                original = service.resolve(value)
                await service.read_bytes(original)
                paths.append(original.native)
            return await self._execute_request(admitted, args, controller_file_paths=paths)

    async def _execute_request(self, admitted, args, *, controller_file_paths=None):
        captured = admitted.captured
        context = admitted.context
        owner = captured.owner_values()
        operation_id = captured.operation_id
        payload = public_embedded_arguments(args)
        payload["action"] = str(args["action"]).strip().lower()
        payload.update(owner, operation_id=operation_id, browser_request_capture=captured.capture_values()["capture"])
        original = captured.captured_command()
        if original["workspaceNavigation"]:
            payload["source_url"] = original["command"]["url"]
        if controller_file_paths is not None:
            payload["controller_file_paths"] = controller_file_paths
        if payload["action"] in {"navigate", "create_tab"} and str(args.get("url") or "").strip() not in {"", "about:blank"}:
            authorization = _owned_preview_navigation_authorization(str(args["url"]), context)
            if authorization is not None:
                payload["navigation_authorization"] = {**authorization, "operation_id": operation_id}
        remaining_ms = max(1, int(browser_remaining_seconds() * 1000))
        if payload["action"] == "wait_for_element" and args.get("timeout_ms", 5000):
            payload["operation_timeout_ms"] = min(remaining_ms, max(1, int(args.get("timeout_ms", 5000))))
        else:
            payload["operation_timeout_ms"] = remaining_ms
        async with httpx.AsyncClient(timeout=browser_remaining_seconds(), follow_redirects=False, trust_env=False) as client:
            if payload["action"] == "discover":
                health = await client.get(f"{self.endpoint.rstrip('/')}/v1/health", headers=self.headers)
                health.raise_for_status()
                capabilities = health.json()
                if capabilities["browserEnabled"] is False:
                    return capabilities
            try:
                captured.execution.bind(self.endpoint, self.headers, {key: payload[key]
                    for key in ("conversation_id", "window_instance_id", "window_binding_token", "operation_id")})
                browser_submission.get()["submitted"] = True
                response = await client.post(f"{self.endpoint.rstrip('/')}/v1/command", headers=self.headers, json=payload)
                result = response.json()
                approval_error = ""
                while result.get("status") == "approval_required":
                    request = result["browser_approval"]
                    remaining = browser_remaining_seconds()
                    local_timeout = _browser_operation_timeout.get()
                    local_timeout.reschedule(context.deadline_monotonic)
                    try:
                        accepted = await self._approve_subject(admitted, request["subject"], original["command"],
                            request_id="browser_permission_" + request["id"])
                    except PermissionError as error:
                        approval_error = str(error)
                        accepted = False
                    finally:
                        resumed_deadline = _operation_deadline(context, remaining)
                        browser_deadline.set(resumed_deadline)
                        if not local_timeout.expired():
                            local_timeout.reschedule(resumed_deadline)
                    response = await client.post(f"{self.endpoint.rstrip('/')}/v1/operation", headers=self.headers,
                        timeout=browser_remaining_seconds(), json={"operation_id": operation_id,
                            "conversation_id": owner["conversation_id"], "window_instance_id": owner["window_instance_id"],
                            "window_binding_token": owner["window_binding_token"], "action": "approval",
                            "browser_approval_id": request["id"], "accepted": accepted})
                    result = response.json()
                if approval_error:
                    result["error"] = approval_error + " " + result.get("error", "")
            except (asyncio.CancelledError, httpx.TimeoutException) as error:
                reason = "timeout" if asyncio.get_running_loop().time() >= browser_deadline.get() else "cancelled"
                receipt = await self._cancel_operation(admitted, reason)
                if isinstance(error, asyncio.CancelledError):
                    error.cleanup_receipt = receipt
                    raise
                return {"ok": False, "status": "timeout", "cleanup_receipt": receipt,
                    "error": "Embedded browser operation timed out; inspect its recorded outcome before retrying."}
            except Exception as error:
                error.cleanup_receipt = await self._cancel_operation(admitted, "cancelled")
                raise
        receipt = result.get("cleanup_receipt")
        if receipt:
            captured.execution.record_receipt(context, operation_id, receipt)
            if receipt.get("pending"):
                self._retain_operation(admitted, receipt)
        if response.status_code >= 400:
            result = {**result, "ok": False,
                "error": result.get("error") or f"Embedded browser command failed: HTTP {response.status_code}"}
        if payload["action"] == "discover" and result.get("ok") is not False:
            result["browserEnabled"] = capabilities["browserEnabled"]
        return result

    async def _cancel_operation(self, admitted, reason):
        captured = admitted.captured
        receipt = uncertain_browser_receipt(captured.operation_id, reason)
        captured.execution.record_receipt(admitted.context, captured.operation_id, receipt)
        task = asyncio.create_task(self._complete_cancellation(admitted, reason, receipt))
        retain_cleanup_task(task, admitted.context.pending_cleanup_tasks)
        captured.execution.retain(task, captured.operation_id, receipt)
        try:
            with anyio.CancelScope(shield=True):
                await asyncio.shield(task)
        except asyncio.CancelledError as error:
            error.cleanup_receipt = receipt
            raise
        return receipt

    async def _complete_cancellation(self, admitted, reason, receipt):
        captured = admitted.captured
        owner = captured.owner_values()
        try:
            async with asyncio.timeout(1), httpx.AsyncClient(timeout=1, follow_redirects=False, trust_env=False) as client:
                response = await client.post(f"{self.endpoint.rstrip('/')}/v1/operation", headers=self.headers,
                    json={"action": "cancel", "operation_id": captured.operation_id,
                        "conversation_id": owner["conversation_id"], "window_instance_id": owner["window_instance_id"],
                        "window_binding_token": owner["window_binding_token"], "reason": reason})
                response.raise_for_status()
                receipt.update(response.json()["cleanup_receipt"])
        except (httpx.HTTPError, TimeoutError) as error:
            receipt["cancellation_error"] = str(error) or type(error).__name__
        captured.execution.record_receipt(admitted.context, captured.operation_id, receipt)
        if receipt.get("pending"):
            self._retain_operation(admitted, receipt)

    def _retain_operation(self, admitted, receipt):
        captured = admitted.captured
        owner = captured.owner_values()
        context = admitted.context

        async def settle():
            try:
                async with httpx.AsyncClient(timeout=None, follow_redirects=False, trust_env=False) as client:
                    response = await client.post(f"{self.endpoint.rstrip('/')}/v1/operation", headers=self.headers,
                        json={"action": "wait", "operation_id": captured.operation_id,
                            "conversation_id": owner["conversation_id"], "window_instance_id": owner["window_instance_id"],
                            "window_binding_token": owner["window_binding_token"]})
                    response.raise_for_status()
                    observed = response.json()["cleanup_receipt"]
            except httpx.HTTPError as error:
                receipt["observation_error"] = str(error)
                captured.execution.record_receipt(context, captured.operation_id, receipt)
                return
            receipt.update(observed)
            captured.execution.record_receipt(context, captured.operation_id, receipt, after_deadline=True)

        task = asyncio.create_task(settle())
        retain_cleanup_task(task, context.pending_cleanup_tasks)
        captured.execution.retain(task, captured.operation_id, receipt)
