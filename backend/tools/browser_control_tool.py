from __future__ import annotations

import asyncio
import base64
import binascii
from copy import copy
import json
import os
from typing import Any
from urllib.parse import quote, urlparse

import httpx

from backend.permissions.context import ToolExecutionContext
from backend.tools.base import (
    TOOL_SIDE_EFFECT_EXTERNAL,
    TOOL_SIDE_EFFECT_NONE,
    BaseTool,
    PermissionLevel,
    ToolResult,
    ToolSchema,
    artifact_owner_workspace_root,
    truncate_tool_result,
)
from backend.tools.contracts import ToolSpec
from backend.tools.embedded_browser_service import (
    BROWSER_ACTIONS, BROWSER_PRIVATE_READ_ACTIONS, BROWSER_READ_ACTIONS,
    BROWSER_WRITE_ACTIONS, CapturedEmbeddedBrowserRequest, EmbeddedBrowserService,
    _browser_operation_timeout, embedded_browser_owner, public_embedded_arguments,
    uncertain_browser_receipt, validate_browser_input,
)

from backend.tools.browser_support import (
    _DOM_SNAPSHOT_JS,
    _bool_arg,
    _cdp_session,
    _endpoint_error,
    _endpoint_url,
    _focus_selector_js,
    _format_console_events,
    _format_discovery,
    _format_network_events,
    _format_targets,
    _is_workspace_html_target,
    _json_dict,
    _json_list,
    _max_chars,
    _navigation_policy_error,
    _normalize_endpoint,
    _resolved_navigation_url,
    _runtime_evaluate,
    _runtime_value,
    _scroll_by_js,
    _scroll_selector_js,
    _selector_point_js,
    _stringify_value,
    _validate_float,
    _validate_int_range,
    _validate_ws_url,
    API_IMAGE_MAX_BASE64_SIZE,
    DEFAULT_CDP_ENDPOINT,
    BROWSER_OPERATION_SECONDS,
    browser_deadline,
    browser_submission,
    browser_remaining_seconds,
)

_SCREENSHOT_MEDIA_TYPES = frozenset({
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
})
_SCREENSHOT_MAGIC: dict[str, tuple[bytes, ...]] = {
    "image/png": (b"\x89PNG\r\n\x1a\n",),
    "image/jpeg": (b"\xff\xd8\xff",),
    "image/webp": (b"RIFF",),
    "image/gif": (b"GIF87a", b"GIF89a"),
}


def _validated_screenshot_payload(
    raw_data: Any,
    declared_media_type: Any = "",
) -> tuple[str, str, int]:
    """Normalize and validate one browser screenshot before it is persisted."""

    data = str(raw_data or "").strip()
    if not data:
        raise ValueError("browser returned no screenshot data")

    media_type = str(declared_media_type or "").split(";", 1)[0].strip().lower()
    if media_type == "image/jpg":
        media_type = "image/jpeg"
    if data.lower().startswith("data:"):
        header, separator, encoded = data.partition(",")
        if not separator or ";base64" not in header.lower():
            raise ValueError("browser screenshot must be base64 encoded")
        embedded_media_type = header[5:].split(";", 1)[0].strip().lower()
        if embedded_media_type == "image/jpg":
            embedded_media_type = "image/jpeg"
        if embedded_media_type:
            if media_type and media_type != embedded_media_type:
                raise ValueError("browser screenshot MIME type does not match its data URL")
            media_type = embedded_media_type
        data = encoded.strip()

    if not media_type:
        media_type = "image/png"
    if media_type not in _SCREENSHOT_MEDIA_TYPES:
        raise ValueError(f"unsupported browser screenshot MIME type: {media_type or 'unknown'}")
    if len(data) > API_IMAGE_MAX_BASE64_SIZE:
        raise ValueError("browser screenshot exceeds the 5 MiB API image limit")
    try:
        decoded = base64.b64decode(data, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("browser screenshot contains invalid base64 data") from exc
    if not decoded:
        raise ValueError("browser screenshot is empty")
    if media_type == "image/webp":
        valid_magic = len(decoded) >= 12 and decoded.startswith(b"RIFF") and decoded[8:12] == b"WEBP"
    else:
        valid_magic = decoded.startswith(_SCREENSHOT_MAGIC[media_type])
    if not valid_magic:
        raise ValueError(f"browser screenshot data does not match {media_type}")
    return data, media_type, len(decoded)


class BrowserControlTool(BaseTool):
    """Chrome DevTools Protocol control for local browser sessions."""

    name = "browser_control"
    description = (
        "Inspect or control the configured MiniCode embedded browser, or an existing "
        "local Chrome/Edge DevTools Protocol session. Supports discovery, navigation, "
        "screenshots, DOM/text/html inspection, selector waits, console/network logs, "
        "clicking, typing, scrolling, key presses, and page JavaScript evaluation. "
        "Embedded downloads require allow_download for the exact URL before the initiating action; "
        "when a blob URL is created during the action, set_blob_download_origin binds the current main frame's origin first. "
        "list_downloads reads the original conversation's admitted download results. "
        "Navigate to public HTTP(S) URLs without embedded credentials and resolving to "
        "public addresses, subject to network policy, or pass an existing "
        "workspace .html/.htm path directly: the tool starts an owned static preview "
        "instead of opening file:// in the browser. Static launch is asynchronous; "
        "starting means launch accepted, not ready or failed. Verify its current URL "
        "with preview_server before claiming HTTP readiness. Local/private/unresolved "
        "URLs need "
        "an active preview owned by the current session, conversation and workspace, "
        "or preview-origin metadata supplied by the host runtime. Ownership metadata "
        "is not user authorization or a health check; never invent it or a preview URL, "
        "or reuse a URL after its preview stopped, failed or restarted. A loopback "
        "debugger endpoint does not authorize arbitrary localhost pages. Remote CDP "
        "endpoints are rejected; this tool does not launch Chrome/Edge. Operate only "
        "within the user's main task and current permission flow; do not evade a "
        "policy denial with another endpoint, URL spelling, page script or tool. "
        "For a blocked or policy-refused result, follow the provided guidance and preserve "
        "diagnostic detail; a policy refusal alone does not prove a launch failure. "
        "Navigation success means navigation was requested, not that the page is ready "
        "or correct: inspect the actual URL, DOM/text and screenshot. "
        "Operations have a 30-second deadline; wait_for_element uses its timeout_ms. "
        "A timeout or cancellation can leave already submitted page actions running. "
        "Read the cleanup evidence and inspect the page before retrying such actions."
    )
    permission = PermissionLevel.AUTO
    read_only = True
    open_world = True
    result_kind = "browser"
    # Keep browser operations in their canonical activity lane all the way
    # through tool-result projection.  The old genericTool value made the
    # frontend render screenshots as an undifferentiated tool and prevented
    # browser-specific disclosure/thumbnail behavior from being selected.
    activity_kind = "browser"
    display_label = "Browser"
    max_result_chars = None
    workspace_path_fields = ("file_paths",)
    requires_execution_environment = True
    _prepared_request: CapturedEmbeddedBrowserRequest | None = None
    _prepared_browser_service: EmbeddedBrowserService | None = None
    _site_tool_json = ""

    _READ_ACTIONS = BROWSER_READ_ACTIONS
    _PRIVATE_READ_ACTIONS = BROWSER_PRIVATE_READ_ACTIONS
    _WRITE_ACTIONS = BROWSER_WRITE_ACTIONS
    _ACTIONS = BROWSER_ACTIONS
    _MAX_TARGETS = 30
    _MAX_RESULT_CHARS = 20_000

    def get_spec(self) -> ToolSpec:
        return ToolSpec(
            name=self.name,
            capability="browser.cdp",
            toolset="browser",
            exposure="deferred",
            required_args=("action",),
        )

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": sorted(self._ACTIONS),
                        "description": (
                            "Browser action. discover/list_targets identify pages; navigate only requests "
                            "navigation. Inspect get_url/get_dom/get_text/screenshot for actual page state. "
                            "Navigation, interaction, evaluation and page-content reads declare confirmation; "
                            "the runtime applies the current permission policy."
                            " Embedded-only allow_download grants the exact url once for 10 seconds; "
                            "call it before the click/navigation which starts a download. "
                            "list_downloads returns actual admitted downloads for this conversation."
                            " set_blob_download_origin permits one real main-frame blob download from origin, "
                            "optionally narrowed to url; pass origin:null to clear that permission."
                        ),
                    },
                    "cdp_endpoint": {
                        "type": "string",
                        "description": (
                            "Optional local HTTP debugger endpoint, not a page/preview URL. Omit to use "
                            "the embedded browser when configured; otherwise defaults to "
                            "http://127.0.0.1:9222 for an existing CDP session. Remote endpoints are "
                            "rejected. Setting this does not bypass page navigation policy."
                        ),
                    },
                    "target_id": {
                        "type": "string",
                        "description": (
                            "Page id from a recent discover/list_targets result. Keep inspection and "
                            "interaction on the same authorized page. External CDP defaults to the first "
                            "page when omitted; that is not evidence that the page belongs to the task."
                        ),
                    },
                    "url": {
                        "type": "string",
                        "description": (
                            "For navigate: a public HTTP(S) URL, or an existing .html/.htm file inside "
                            "the active workspace (relative/absolute path or local file:// URL). Passing "
                            "the file directly automatically starts an owned static preview; a separate "
                            "preview_server start is not required. This launch is asynchronous: owned "
                            "does not mean HTTP-ready. Check preview_server status/verify using the "
                            "current returned URL before claiming readiness. For an explicit preview, "
                            "use its "
                            "fresh start/status URL exactly, including any port, token and file path. "
                            "Never construct, alter or reuse a failed/stopped/restarted preview URL. "
                            "A detected port or user-provided localhost URL alone does not establish "
                            "runtime preview ownership; navigation remains subject to policy."
                        ),
                    },
                    "origin": {
                        "type": ["string", "null"],
                        "description": "For set_blob_download_origin: the current embedded page's exact HTTP(S) origin; null clears this turn's pending blob permission.",
                    },
                    "selector": {
                        "type": "string",
                        "description": (
                            "CSS selector observed on the selected page for click/type/scroll/wait_for_element. "
                            "wait_for_element checks presence, not visibility, page health or rendering correctness."
                        ),
                    },
                    "text": {
                        "type": "string",
                        "description": "Text for type; inserts into the selector, or the active element if selector is omitted.",
                    },
                    "key": {
                        "type": "string",
                        "description": "Keyboard key for action='press_key', e.g. Enter, Tab, Escape.",
                    },
                    "expression": {
                        "type": "string",
                        "description": (
                            "Page JavaScript for evaluate, declared as requiring confirmation. This is "
                            "not a general code-mode runtime. Do not use scripts, fetch or location "
                            "changes to bypass task authorization or a navigation/network denial."
                        ),
                    },
                    "x": {"type": "number", "description": "Viewport x coordinate for coordinate click."},
                    "y": {"type": "number", "description": "Viewport y coordinate for coordinate click."},
                    "delta_x": {"type": "number", "description": "Horizontal scroll delta. Defaults to 0."},
                    "delta_y": {"type": "number", "description": "Vertical scroll delta. Defaults to 600."},
                    "wait_ms": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 5000,
                        "description": (
                            "Optional milliseconds after CDP navigation or for console/network event "
                            "capture. Not an HTTP readiness check; log capture is not guaranteed to "
                            "include requests or errors from before this action."
                        ),
                    },
                    "timeout_ms": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 30000,
                        "description": "Total milliseconds for wait_for_element, including CDP setup (default 5000). Zero checks once with the normal 30-second operation limit; not a preview health-check timeout.",
                    },
                    "max_chars": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 200000,
                        "description": "Maximum characters returned for text/html/dom/evaluate/log actions.",
                    },
                    "clear": {
                        "type": "boolean",
                        "description": "Clear the selected element before type when a selector is provided.",
                    },
                    "file_chooser_id": {"type": "string", "description": "For upload_files: the original chooser id returned by wait_for_file_chooser on this tab."},
                    "file_paths": {"type": "array", "items": {"type": "string"}, "minItems": 1,
                        "description": "For upload_files: files in the selected local execution environment. The original filesystem and sandbox authorize each file before the native chooser receives it."},
                    "method": {"type": "string", "description": "For embedded-only cdp: a supported public Chrome DevTools Protocol method. Requires Full CDP access in Browser settings; raw navigation, file upload and browser-global methods are unavailable."},
                    "params": {"type": "object", "description": "For cdp: the method's exact parameters."},
                    "query": {"type": "string", "description": "For history_search: text to match against real embedded-browser history."},
                    "source": {"type": "string", "enum": ["all", "agent", "other"], "description": "For history_search: the source of visits to include."},
                    "registration_id": {"type": "string", "description": "For webmcp_invoke_tool: the exact original registration_id from webmcp_list_tools on this page."},
                    "input": {"description": "For webmcp_invoke_tool: JSON input matching the discovered tool's input_schema."},
                },
                "required": ["action"],
            },
        )

    def validate_input(self, args: dict[str, Any] | None = None) -> str:
        return validate_browser_input(args)

    def check_permission(self, args: dict[str, Any] | None = None, context=None) -> PermissionLevel | None:
        if self._prepared_request is not None:
            decision = self._prepared_request.capture_values()["decision"]
            # Browser permissions are distinct, resource-specific elicitation
            # producers. The captured hard denial remains a tool refusal;
            # origin/transfer/history prompts run through the original owner
            # before page execution, independently of ordinary tool routing.
            return PermissionLevel.ALWAYS_DENY if decision == "deny" else PermissionLevel.AUTO
        action = str((args or {}).get("action") or "").strip().lower()
        if action in self._WRITE_ACTIONS or action in self._PRIVATE_READ_ACTIONS:
            return PermissionLevel.CONFIRM
        return PermissionLevel.AUTO

    def is_read_only(self, args: dict[str, Any] | None = None) -> bool:
        action = str((args or {}).get("action") or "").strip().lower()
        return action not in self._WRITE_ACTIONS

    def get_side_effect_kind(self, args: dict[str, Any] | None = None) -> str:
        action = str((args or {}).get("action") or "").strip().lower()
        return TOOL_SIDE_EFFECT_EXTERNAL if action in self._WRITE_ACTIONS else TOOL_SIDE_EFFECT_NONE

    @property
    def requires_strict_approval(self) -> bool:
        return bool(self._site_tool_json)

    def browser_site_tool_approval(self) -> dict[str, Any]:
        descriptor = json.loads(self._site_tool_json)
        host = urlparse(descriptor["origin"]).netloc
        name = descriptor["name"]
        title = f"{descriptor['title']} ({name})" if descriptor.get("title") else name
        annotations = descriptor.get("annotations") or {}
        return {"server": "browser-use", "tool_name": f"webmcp:{quote(host, safe='')}:{quote(name, safe='')}",
            "connector_id": "browser-use", "connector_name": "MiniCode Embedded Browser",
            "tool_title": f"Invoke {title} on {host}", "tool_description": descriptor.get("description"),
            "annotations": {"read_only_hint": annotations.get("readOnlyHint"),
                "destructive_hint": annotations.get("destructiveHint"), "open_world_hint": annotations.get("openWorldHint")},
            "origin": descriptor["origin"], "page_url": descriptor["pageUrl"],
            "approval_mode": "prompt", "allow_session_remember": False, "allow_persistent_approval": False}

    _embedded_owner = staticmethod(embedded_browser_owner)
    _public_embedded_arguments = staticmethod(public_embedded_arguments)

    async def prepare_for_execution(self, context, args: dict[str, Any]):
        endpoint = str(os.environ.get("MINICODE_EMBEDDED_BROWSER_ENDPOINT") or "").strip()
        if not endpoint:
            return self
        if str(args.get("cdp_endpoint") or "").strip():
            raise ValueError(
                "External cdp_endpoint cannot be used while the embedded browser is configured."
            )
        from backend.agent.final_tool_request import canonical_tool_request_digest
        digest = canonical_tool_request_digest(self.policy_identity, args)
        if self._prepared_request is not None:
            if self._prepared_request.arguments_digest != digest or self._prepared_browser_service.endpoint != endpoint:
                raise ValueError("The original Browser command changed while approval was pending. Submit the action again.")
            return self
        service = EmbeddedBrowserService.configured()
        captured = await service.capture(context, args, policy_identity=self.policy_identity)
        prepared = copy(self)
        prepared._prepared_request = captured
        prepared._prepared_browser_service = service
        site_tool = captured.capture_values().get("siteTool")
        prepared._site_tool_json = json.dumps(site_tool, ensure_ascii=False) if site_tool is not None else ""
        return prepared

    async def execute(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        validation = self.validate_input(args)
        if validation:
            return self._error_result(validation)
        action = args["action"].strip().lower()
        embedded_endpoint = str(os.environ.get("MINICODE_EMBEDDED_BROWSER_ENDPOINT") or "").strip()
        if embedded_endpoint and str(args.get("cdp_endpoint") or "").strip():
            return self._error_result(
                "External cdp_endpoint cannot be used while the embedded browser is configured."
            )
        uses_embedded = bool(self._prepared_request is not None or embedded_endpoint)
        if uses_embedded:
            from backend.agent.final_tool_request import canonical_tool_request_digest
            if self._prepared_request is None or self._prepared_browser_service.endpoint != embedded_endpoint:
                return self._error_result("Embedded browser execution requires its original captured request before approval")
            if canonical_tool_request_digest(self.policy_identity, args) != self._prepared_request.arguments_digest:
                return self._error_result("The original Browser arguments changed after approval")
            try:
                admitted = self._prepared_browser_service.admit(self._prepared_request,
                    context.final_tool_request if context is not None else None, context,
                    prepared_tool=self, owns_arguments=True)
            except ValueError as error:
                return self._error_result(str(error))
            raw = await self._prepared_browser_service.execute(admitted)
            result = self._embedded_result(action, self._prepared_request.argument_values(), raw, context)
            result.cleanup_receipt = raw.get("cleanup_receipt", {})
            return result
        timeout = BROWSER_OPERATION_SECONDS
        if action == "wait_for_element":
            timeout_ms = args.get("timeout_ms", 5000)
            if timeout_ms:
                # Provide proportional headroom above the inner selector poll
                # deadline so normal element-missing timeout completes cleanly
                # without racing the outer operation timeout or inflating short
                # explicit deadlines.
                timeout_s = float(timeout_ms) / 1000.0
                timeout = timeout_s + min(5.0, max(0.05, timeout_s * 0.25))
        deadline = asyncio.get_running_loop().time() + timeout
        if context is not None and context.deadline_monotonic is not None:
            deadline = min(deadline, context.deadline_monotonic)
        submission = {"submitted": False, "mutates": action in self._WRITE_ACTIONS}
        deadline_token = browser_deadline.set(deadline)
        submission_token = browser_submission.set(submission)
        operation_timeout = asyncio.timeout_at(deadline)
        timeout_token = _browser_operation_timeout.set(operation_timeout)
        try:
            async with operation_timeout:
                return await self._execute(args, context)
        except asyncio.CancelledError as exc:
            if submission["submitted"] and not hasattr(exc, "cleanup_receipt"):
                exc.cleanup_receipt = self._uncertain_receipt(
                    str(getattr(context, "tool_call_id", "") or "cdp"), "cancelled",
                )
            raise
        except TimeoutError as exc:
            receipt = getattr(exc.__cause__, "cleanup_receipt", {})
            if submission["submitted"] and not receipt:
                receipt = self._uncertain_receipt(str(getattr(context, "tool_call_id", "") or "cdp"), "timeout")
            return ToolResult(
                content=f"Browser operation '{action}' timed out. Inspect the page before retrying any submitted action.",
                is_error=True, status="timeout", result_kind=self.result_kind,
                cleanup_receipt=receipt,
            )
        finally:
            _browser_operation_timeout.reset(timeout_token)
            browser_submission.reset(submission_token)
            browser_deadline.reset(deadline_token)

    _uncertain_receipt = staticmethod(uncertain_browser_receipt)

    async def _execute(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        action = str(args.get("action") or "").strip().lower()
        if action in {
            "create_tab",
            "close_tab",
            "history_search",
            "wait_for_file_chooser",
            "upload_files",
            "cdp",
            "webmcp_list_tools",
            "webmcp_invoke_tool",
            "allow_download",
            "set_blob_download_origin",
            "list_downloads",
        }:
            return self._error_result(f"{action} requires the configured embedded browser")
        if action == "navigate":
            # A workspace HTML file (or a file:// URL pointing at one) is a
            # legitimate navigation intent, not a policy violation. Serve it
            # over the owned loopback preview and continue with that URL so the
            # model does not have to discover preview_server on its own.
            resolved_url, resolve_error = await _resolved_navigation_url(
                str(args.get("url") or "").strip(),
                context,
            )
            if resolve_error:
                return self._error_result(resolve_error)
            args = {**args, "url": resolved_url}
            navigation_error = await _navigation_policy_error(resolved_url, context)
            if navigation_error:
                return ToolResult(
                    content=(
                        "Browser navigation was blocked: this target is not an active preview "
                        "owned by the current session and conversation. For workspace HTML, "
                        "navigate using the workspace-relative HTML path. For a preview URL, "
                        "check preview_server(action='status'); start or restart the owned preview "
                        "and verify its new URL before navigating. Do not guess a localhost port "
                        "or bypass the private-network boundary. " + navigation_error
                    ),
                    is_error=True,
                    status="blocked",
                    result_kind=self.result_kind,
                    error_kind="network_policy",
                    user_summary="浏览器访问受限：目标不是当前会话正在运行的预览。请检查预览服务状态，或直接使用工作区内的 HTML 路径。",
                    developer_detail=navigation_error,
                    recoverable=True,
                    projection="error",
                    model_observation="Preview ownership or liveness must be established before local browser navigation. Check status/verify or navigate a workspace HTML path; do not bypass the boundary.",
                )
        endpoint = _normalize_endpoint(str(args.get("cdp_endpoint") or DEFAULT_CDP_ENDPOINT))
        try:
            if action == "discover":
                version, targets = await self._discover(endpoint)
                return ToolResult(
                    content=truncate_tool_result(_format_discovery(endpoint, version, targets), self._MAX_RESULT_CHARS),
                    result_kind=self.result_kind,
                    display_summary=f"CDP: {len(targets)} target(s)",
                )
            if action == "list_targets":
                targets = await self._list_targets(endpoint)
                return ToolResult(
                    content=truncate_tool_result(_format_targets(targets), self._MAX_RESULT_CHARS),
                    result_kind=self.result_kind,
                    display_summary=f"Browser targets: {len(targets)}",
                )
            if action == "navigate":
                return await self._navigate(endpoint, args)
            if action == "screenshot":
                return await self._screenshot(endpoint, args, context)
            if action == "get_url":
                return await self._get_url(endpoint, args)
            if action == "get_text":
                return await self._get_text(endpoint, args)
            if action == "get_html":
                return await self._get_html(endpoint, args)
            if action == "get_dom":
                return await self._get_dom(endpoint, args)
            if action == "wait_for_element":
                return await self._wait_for_element(endpoint, args)
            if action == "get_console_logs":
                return await self._get_console_logs(endpoint, args)
            if action == "get_network_logs":
                return await self._get_network_logs(endpoint, args)
            if action == "click":
                return await self._click(endpoint, args)
            if action == "type":
                return await self._type(endpoint, args)
            if action == "press_key":
                return await self._press_key(endpoint, args)
            if action == "scroll":
                return await self._scroll(endpoint, args)
            if action == "evaluate":
                return await self._evaluate(endpoint, args)
        except httpx.TimeoutException as exc:
            raise TimeoutError("CDP HTTP request timed out") from exc
        except httpx.HTTPError as exc:
            return self._error_result(f"CDP HTTP request failed: {exc}")
        except TimeoutError:
            raise
        except json.JSONDecodeError as exc:
            return self._error_result(f"Invalid CDP JSON response: {exc}")
        except RuntimeError as exc:
            return self._error_result(str(exc))
        except OSError as exc:
            return self._error_result(f"CDP connection failed: {exc}")

        return self._error_result(f"Unsupported action: {action}")

    def _embedded_result(self, action, args, result, context) -> ToolResult:
        if action == "discover" and result.get("browserEnabled") is False:
            return ToolResult(
                content="Browser: MiniCode Embedded Browser\nBuilt-in browser control: disabled in Browser settings. Do not control it until the user enables it.",
                result_kind=self.result_kind, display_summary="内置浏览器控制已停用",
            )
        if result.get("ok") is False:
            return ToolResult(
                content=str(result["error"]), is_error=True, status=result.get("status") or "failed",
                result_kind=self.result_kind, cleanup_receipt=result.get("cleanup_receipt", {}),
                **{key: result[key] for key in ("error_kind", "user_summary", "developer_detail",
                    "recoverable", "projection", "model_observation") if key in result},
            )

        targets = _json_list(result.get("targets"))
        target = _json_dict(result.get("target"))
        if action == "discover":
            lines = [
                f"Browser: {result.get('browser') or 'MiniCode Embedded Browser'}",
                "Built-in browser control: enabled",
                f"Targets: {len(targets)}",
                *_format_targets(targets).splitlines(),
            ]
            return ToolResult(content=truncate_tool_result("\n".join(lines), self._MAX_RESULT_CHARS), result_kind=self.result_kind, display_summary=f"内置浏览器：{len(targets)} 个页面")
        if action == "list_targets":
            return ToolResult(content=truncate_tool_result(_format_targets(targets), self._MAX_RESULT_CHARS), result_kind=self.result_kind, display_summary=f"浏览器页面：{len(targets)}")
        if action == "screenshot":
            data = str(result.get("data") or "")
            try:
                data, media_type, raw_size = _validated_screenshot_payload(
                    data,
                    result.get("mimeType"),
                )
            except ValueError as exc:
                return self._error_result(f"Embedded browser screenshot is invalid: {exc}")
            artifact_store = getattr(context, "artifact_store", None) if context else None
            conversation_id = str(getattr(context, "conversation_id", "") or "").strip() if context else ""
            workspace_root = artifact_owner_workspace_root(context)
            artifact_id = artifact_store.save(
                data,
                source="browser_control.embedded_screenshot",
                type="image",
                preview_lines=1,
                conversation_id=conversation_id,
                workspace_root=workspace_root,
                media_type=media_type,
            ) if artifact_store is not None else None
            content = [
                "Screenshot captured.",
                f"Target: {target.get('id') or ''} {target.get('title') or ''}".rstrip(),
                f"URL: {target.get('url') or ''}",
                f"{media_type} bytes: {raw_size}",
            ]
            if artifact_id:
                content.append(f"Artifact: {artifact_id}")
                content.append(f"Markdown image: ![Browser screenshot](artifact://{artifact_id})")
            return ToolResult(
                content="\n".join(content),
                artifact_id=artifact_id,
                artifact_preview=f"{media_type} screenshot, {raw_size} bytes" if artifact_id else None,
                result_kind=self.result_kind,
                display_summary="浏览器截图",
                images=[{"media_type": media_type, "data": data}],
                artifact_kind="image" if artifact_id else None,
                artifact_media_type=media_type if artifact_id else None,
                artifact_bytes=raw_size if artifact_id else None,
            )
        if action == "create_tab":
            return ToolResult(content=f"Tab created.\nTarget: {target.get('id') or ''} {target.get('title') or ''}\nURL: {target.get('url') or args.get('url') or 'about:blank'}", result_kind=self.result_kind, display_summary="已新建浏览器标签页")
        if action == "close_tab":
            return ToolResult(content=f"Tab closed.\nTarget: {target.get('id') or args.get('target_id') or ''} {target.get('title') or ''}", result_kind=self.result_kind, display_summary="已关闭浏览器标签页")
        if action == "navigate":
            return ToolResult(content=f"Navigation requested.\nTarget: {target.get('id') or ''} {target.get('title') or ''}\nURL: {target.get('url') or args.get('url') or ''}", result_kind=self.result_kind, display_summary="浏览器已导航")
        if action == "allow_download":
            return ToolResult(content=f"One download allowed for the exact URL for 10 seconds.\nTarget: {target.get('id') or ''}\nURL: {result['value']}", result_kind=self.result_kind, display_summary="已允许本次下载")
        if action == "set_blob_download_origin":
            return ToolResult(content=f"Blob download origin {'cleared' if result['value'] is None else 'registered: ' + result['value']}.\nTarget: {target.get('id') or ''}", result_kind=self.result_kind, display_summary="已更新本页 Blob 下载许可")
        if action == "list_downloads":
            return ToolResult(content=truncate_tool_result(json.dumps(result["value"], ensure_ascii=False, indent=2), self._MAX_RESULT_CHARS), result_kind=self.result_kind, display_summary="浏览器下载")
        if action == "get_url":
            return ToolResult(content=f"Target: {target.get('id') or ''}\nTitle: {target.get('title') or ''}\nURL: {target.get('url') or ''}", result_kind=self.result_kind, display_summary="浏览器地址")
        if action == "wait_for_element":
            if not result.get("value"):
                return self._error_result(str(result.get("error") or "Element was not found"))
            return ToolResult(content=f"Element found: {args.get('selector') or ''}", result_kind=self.result_kind, display_summary="已找到页面元素")
        if action == "click":
            return ToolResult(content=f"Clicked {result.get('value') or args.get('selector') or 'coordinates'}", result_kind=self.result_kind, display_summary="浏览器点击")
        if action == "type":
            return ToolResult(content=f"Typed {result.get('value') or 0} character(s)", result_kind=self.result_kind, display_summary="浏览器输入")
        if action == "press_key":
            return ToolResult(content=f"Pressed key: {result.get('value') or args.get('key') or ''}", result_kind=self.result_kind, display_summary="浏览器按键")
        value = result.get("value")
        content = json.dumps(value, ensure_ascii=False, indent=2) if isinstance(value, (dict, list)) else _stringify_value(value)
        labels = {
            "get_text": "浏览器文本",
            "get_html": "浏览器 HTML",
            "get_dom": "浏览器 DOM",
            "get_console_logs": "浏览器控制台",
            "get_network_logs": "浏览器网络记录",
            "scroll": "浏览器滚动",
            "evaluate": "浏览器执行结果",
            "history_search": "浏览器历史记录",
            "wait_for_file_chooser": "浏览器文件选择器",
            "upload_files": "浏览器上传文件",
            "cdp": "浏览器 CDP 结果",
            "webmcp_list_tools": "网站工具",
            "webmcp_invoke_tool": "网站工具调用结果",
        }
        return ToolResult(
            content=truncate_tool_result(content, _max_chars(args, self._MAX_RESULT_CHARS)),
            result_kind=self.result_kind,
            display_summary=labels.get(action, "浏览器操作完成"),
        )

    async def _discover(self, endpoint: str) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        async with httpx.AsyncClient(timeout=browser_remaining_seconds(), follow_redirects=False, trust_env=False) as client:
            version_resp = await client.get(_endpoint_url(endpoint, "/json/version"))
            version_resp.raise_for_status()
            targets_resp = await client.get(_endpoint_url(endpoint, "/json/list"))
            targets_resp.raise_for_status()
        version = _json_dict(version_resp.json())
        targets = _json_list(targets_resp.json())
        return version, targets[: self._MAX_TARGETS]

    async def _list_targets(self, endpoint: str) -> list[dict[str, Any]]:
        return (await self._fetch_all_targets(endpoint))[: self._MAX_TARGETS]

    async def _fetch_all_targets(self, endpoint: str) -> list[dict[str, Any]]:
        async with httpx.AsyncClient(timeout=browser_remaining_seconds(), follow_redirects=False, trust_env=False) as client:
            response = await client.get(_endpoint_url(endpoint, "/json/list"))
            response.raise_for_status()
        return _json_list(response.json())

    async def _navigate(self, endpoint: str, args: dict[str, Any]) -> ToolResult:
        target = await self._select_target(endpoint, str(args.get("target_id") or "").strip())
        target_ws = _validate_ws_url(str(target.get("webSocketDebuggerUrl") or ""))
        nav_url = str(args.get("url") or "").strip()
        wait_ms = int(args.get("wait_ms") or 0)
        async with _cdp_session(target_ws) as session:
            await session.call("Page.enable")
            result = await session.call("Page.navigate", {"url": nav_url})
            if result.get("errorText"):
                return self._error_result(str(result["errorText"]))
            if wait_ms > 0:
                await session.drain_events(wait_ms / 1000)
        lines = [
            "Navigation requested.",
            f"Target: {target.get('id')} {target.get('title') or ''}".rstrip(),
            f"URL: {nav_url}",
        ]
        if isinstance(result, dict) and result.get("loaderId"):
            lines.append(f"loaderId: {result.get('loaderId')}")
        return ToolResult(content="\n".join(lines), result_kind=self.result_kind, display_summary="Browser navigated")

    async def _screenshot(
        self,
        endpoint: str,
        args: dict[str, Any],
        context: ToolExecutionContext | None,
    ) -> ToolResult:
        target = await self._select_target(endpoint, str(args.get("target_id") or "").strip())
        target_ws = _validate_ws_url(str(target.get("webSocketDebuggerUrl") or ""))
        async with _cdp_session(target_ws) as session:
            await session.call("Page.enable")
            result = await session.call("Page.captureScreenshot", {"format": "png", "fromSurface": True})
        data = str((result or {}).get("data") or "")
        try:
            data, media_type, raw_size = _validated_screenshot_payload(data, "image/png")
        except ValueError as exc:
            return self._error_result(f"CDP screenshot is invalid: {exc}")
        artifact_store = getattr(context, "artifact_store", None) if context else None
        artifact_id = None
        if artifact_store is not None:
            conversation_id = str(getattr(context, "conversation_id", "") or "").strip() if context else ""
            workspace_root = artifact_owner_workspace_root(context)
            artifact_id = artifact_store.save(
                data,
                source="browser_control.screenshot",
                type="image",
                preview_lines=1,
                conversation_id=conversation_id,
                workspace_root=workspace_root,
                media_type=media_type,
            )
        content = [
            "Screenshot captured.",
            f"Target: {target.get('id')} {target.get('title') or ''}".rstrip(),
            f"URL: {target.get('url') or ''}",
            f"{media_type} bytes: {raw_size}",
        ]
        if artifact_id:
            content.append(f"Artifact: {artifact_id}")
            content.append(f"Markdown image: ![Browser screenshot](artifact://{artifact_id})")
        else:
            content.append(f"Base64 chars: {len(data)}")
        return ToolResult(
            content="\n".join(content),
            artifact_id=artifact_id,
            artifact_preview=f"{media_type} screenshot, {raw_size} bytes" if artifact_id else None,
            result_kind=self.result_kind,
            display_summary="Browser screenshot",
            images=[{"media_type": media_type, "data": data}],
            artifact_kind="image" if artifact_id else None,
            artifact_media_type=media_type if artifact_id else None,
            artifact_bytes=raw_size if artifact_id else None,
        )

    async def _get_url(self, endpoint: str, args: dict[str, Any]) -> ToolResult:
        target = await self._select_target(endpoint, str(args.get("target_id") or "").strip())
        lines = [
            f"Target: {target.get('id')}",
            f"Title: {target.get('title') or ''}",
            f"URL: {target.get('url') or ''}",
        ]
        return ToolResult(content="\n".join(lines), result_kind=self.result_kind, display_summary="Browser URL")

    async def _get_text(self, endpoint: str, args: dict[str, Any]) -> ToolResult:
        max_chars = _max_chars(args, self._MAX_RESULT_CHARS)
        value = await self._evaluate_readonly(
            endpoint,
            args,
            f"String(document.body ? document.body.innerText : '').slice(0, {max_chars})",
        )
        content = _stringify_value(value)
        return ToolResult(
            content=truncate_tool_result(content, max_chars),
            result_kind=self.result_kind,
            display_summary="Browser text",
        )

    async def _get_html(self, endpoint: str, args: dict[str, Any]) -> ToolResult:
        max_chars = _max_chars(args, self._MAX_RESULT_CHARS)
        value = await self._evaluate_readonly(
            endpoint,
            args,
            f"String(document.documentElement ? document.documentElement.outerHTML : '').slice(0, {max_chars})",
        )
        content = _stringify_value(value)
        return ToolResult(
            content=truncate_tool_result(content, max_chars),
            result_kind=self.result_kind,
            display_summary="Browser HTML",
        )

    async def _get_dom(self, endpoint: str, args: dict[str, Any]) -> ToolResult:
        value = await self._evaluate_readonly(endpoint, args, _DOM_SNAPSHOT_JS)
        content = json.dumps(value, ensure_ascii=False, indent=2) if not isinstance(value, str) else value
        return ToolResult(
            content=truncate_tool_result(content, _max_chars(args, self._MAX_RESULT_CHARS)),
            result_kind=self.result_kind,
            display_summary="Browser DOM",
        )

    async def _wait_for_element(self, endpoint: str, args: dict[str, Any]) -> ToolResult:
        selector = str(args.get("selector") or "").strip()
        timeout_ms = int(args["timeout_ms"]) if args.get("timeout_ms") is not None else 5000
        target = await self._select_target(endpoint, str(args.get("target_id") or "").strip())
        target_ws = _validate_ws_url(str(target.get("webSocketDebuggerUrl") or ""))
        deadline = asyncio.get_running_loop().time() + (timeout_ms / 1000)
        expression = f"Boolean(document.querySelector({json.dumps(selector)}))"
        async with _cdp_session(target_ws) as session:
            await session.call("Runtime.enable")
            while True:
                found = bool(_runtime_value(await _runtime_evaluate(session, expression)))
                if found:
                    return ToolResult(
                        content=f"Element found: {selector}",
                        result_kind=self.result_kind,
                        display_summary="Element found",
                    )
                if asyncio.get_running_loop().time() >= deadline:
                    break
                await asyncio.sleep(0.2)
        return self._error_result(f"Timed out waiting for element: {selector}")

    async def _get_console_logs(self, endpoint: str, args: dict[str, Any]) -> ToolResult:
        target = await self._select_target(endpoint, str(args.get("target_id") or "").strip())
        target_ws = _validate_ws_url(str(target.get("webSocketDebuggerUrl") or ""))
        wait_ms = int(args["wait_ms"]) if args.get("wait_ms") is not None else 250
        async with _cdp_session(target_ws) as session:
            await session.call("Runtime.enable")
            try:
                await session.call("Log.enable")
            except RuntimeError:
                pass
            if wait_ms > 0:
                await session.drain_events(wait_ms / 1000)
            events = session.events("Runtime.consoleAPICalled") + session.events("Log.entryAdded")
        content = _format_console_events(events)
        return ToolResult(
            content=truncate_tool_result(content, _max_chars(args, self._MAX_RESULT_CHARS)),
            result_kind=self.result_kind,
            display_summary=f"Console logs: {len(events)}",
        )

    async def _get_network_logs(self, endpoint: str, args: dict[str, Any]) -> ToolResult:
        target = await self._select_target(endpoint, str(args.get("target_id") or "").strip())
        target_ws = _validate_ws_url(str(target.get("webSocketDebuggerUrl") or ""))
        wait_ms = int(args["wait_ms"]) if args.get("wait_ms") is not None else 250
        async with _cdp_session(target_ws) as session:
            await session.call("Network.enable")
            if wait_ms > 0:
                await session.drain_events(wait_ms / 1000)
            events = session.events()
        content, count = _format_network_events(events)
        return ToolResult(
            content=truncate_tool_result(content, _max_chars(args, self._MAX_RESULT_CHARS)),
            result_kind=self.result_kind,
            display_summary=f"Network requests: {count}",
        )

    async def _click(self, endpoint: str, args: dict[str, Any]) -> ToolResult:
        selector = str(args.get("selector") or "").strip()
        target = await self._select_target(endpoint, str(args.get("target_id") or "").strip())
        target_ws = _validate_ws_url(str(target.get("webSocketDebuggerUrl") or ""))
        async with _cdp_session(target_ws) as session:
            await session.call("Runtime.enable")
            if selector:
                point = _runtime_value(await _runtime_evaluate(session, _selector_point_js(selector), user_gesture=True))
                if not isinstance(point, dict) or not point.get("ok"):
                    return self._error_result(str((point or {}).get("error") or f"Element not found: {selector}"))
                x = float(point.get("x") or 0)
                y = float(point.get("y") or 0)
            else:
                x = float(args.get("x"))
                y = float(args.get("y"))
            await session.call("Input.dispatchMouseEvent", {"type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1})
            await session.call("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1})
        target_text = selector if selector else f"{x:g},{y:g}"
        return ToolResult(content=f"Clicked {target_text}", result_kind=self.result_kind, display_summary="Browser click")

    async def _type(self, endpoint: str, args: dict[str, Any]) -> ToolResult:
        selector = str(args.get("selector") or "").strip()
        text = str(args.get("text") or "")
        clear = _bool_arg(args.get("clear"))
        target = await self._select_target(endpoint, str(args.get("target_id") or "").strip())
        target_ws = _validate_ws_url(str(target.get("webSocketDebuggerUrl") or ""))
        async with _cdp_session(target_ws) as session:
            await session.call("Runtime.enable")
            if selector:
                focus_result = _runtime_value(await _runtime_evaluate(session, _focus_selector_js(selector, clear), user_gesture=True))
                if not isinstance(focus_result, dict) or not focus_result.get("ok"):
                    return self._error_result(str((focus_result or {}).get("error") or f"Element not found: {selector}"))
            await session.call("Input.insertText", {"text": text})
        target_text = selector or "active element"
        return ToolResult(content=f"Typed {len(text)} character(s) into {target_text}", result_kind=self.result_kind, display_summary="Browser type")

    _CDP_SPECIAL_KEYS: dict[str, tuple[int, str, str]] = {
        "Enter": (13, "Enter", "\r"),
        "Return": (13, "Enter", "\r"),
        "Tab": (9, "Tab", ""),
        "Escape": (27, "Escape", ""),
        "Backspace": (8, "Backspace", ""),
        "Delete": (46, "Delete", ""),
        "Space": (32, "Space", " "),
        "ArrowLeft": (37, "ArrowLeft", ""),
        "ArrowUp": (38, "ArrowUp", ""),
        "ArrowRight": (39, "ArrowRight", ""),
        "ArrowDown": (40, "ArrowDown", ""),
        "Home": (36, "Home", ""),
        "End": (35, "End", ""),
        "PageUp": (33, "PageUp", ""),
        "PageDown": (34, "PageDown", ""),
    }

    async def _press_key(self, endpoint: str, args: dict[str, Any]) -> ToolResult:
        key = str(args.get("key") or "").strip()
        special = self._CDP_SPECIAL_KEYS.get(key)
        if special is not None:
            vk_code, dom_code, text = special
            canonical_key = "Enter" if key == "Return" else (" " if key == "Space" else key)
            down_payload: dict[str, Any] = {
                "type": "keyDown",
                "key": canonical_key,
                "code": dom_code,
                "windowsVirtualKeyCode": vk_code,
                "nativeVirtualKeyCode": vk_code,
            }
            if text:
                down_payload["text"] = text
                down_payload["unmodifiedText"] = text
            up_payload: dict[str, Any] = {
                "type": "keyUp",
                "key": canonical_key,
                "code": dom_code,
                "windowsVirtualKeyCode": vk_code,
                "nativeVirtualKeyCode": vk_code,
            }
        else:
            text = key if len(key) == 1 else ""
            down_payload = {"type": "keyDown", "key": key, "text": text}
            up_payload = {"type": "keyUp", "key": key}
        target = await self._select_target(endpoint, str(args.get("target_id") or "").strip())
        target_ws = _validate_ws_url(str(target.get("webSocketDebuggerUrl") or ""))
        async with _cdp_session(target_ws) as session:
            await session.call("Input.dispatchKeyEvent", down_payload)
            await session.call("Input.dispatchKeyEvent", up_payload)
        return ToolResult(content=f"Pressed key: {key}", result_kind=self.result_kind, display_summary="Browser key")

    async def _scroll(self, endpoint: str, args: dict[str, Any]) -> ToolResult:
        selector = str(args.get("selector") or "").strip()
        delta_x = float(args.get("delta_x") or 0)
        delta_y = float(args.get("delta_y") if args.get("delta_y") not in (None, "") else 600)
        target = await self._select_target(endpoint, str(args.get("target_id") or "").strip())
        target_ws = _validate_ws_url(str(target.get("webSocketDebuggerUrl") or ""))
        async with _cdp_session(target_ws) as session:
            await session.call("Runtime.enable")
            if selector:
                value = _runtime_value(await _runtime_evaluate(session, _scroll_selector_js(selector), user_gesture=True))
                if isinstance(value, dict) and not value.get("ok"):
                    return self._error_result(str(value.get("error") or f"Element not found: {selector}"))
            else:
                value = _runtime_value(await _runtime_evaluate(session, _scroll_by_js(delta_x, delta_y), user_gesture=True))
        content = _stringify_value(value)
        return ToolResult(content=content, result_kind=self.result_kind, display_summary="Browser scroll")

    async def _evaluate(self, endpoint: str, args: dict[str, Any]) -> ToolResult:
        expression = str(args.get("expression") or "")
        target = await self._select_target(endpoint, str(args.get("target_id") or "").strip())
        target_ws = _validate_ws_url(str(target.get("webSocketDebuggerUrl") or ""))
        async with _cdp_session(target_ws) as session:
            await session.call("Runtime.enable")
            value = _runtime_value(await _runtime_evaluate(session, expression, user_gesture=False))
        content = _stringify_value(value)
        return ToolResult(
            content=truncate_tool_result(content, _max_chars(args, self._MAX_RESULT_CHARS)),
            result_kind=self.result_kind,
            display_summary="Browser evaluate",
        )

    async def _evaluate_readonly(self, endpoint: str, args: dict[str, Any], expression: str) -> Any:
        target = await self._select_target(endpoint, str(args.get("target_id") or "").strip())
        target_ws = _validate_ws_url(str(target.get("webSocketDebuggerUrl") or ""))
        async with _cdp_session(target_ws) as session:
            await session.call("Runtime.enable")
            return _runtime_value(await _runtime_evaluate(session, expression))

    async def _select_target(self, endpoint: str, target_id: str) -> dict[str, Any]:
        targets = await self._fetch_all_targets(endpoint)
        pages = [target for target in targets if str(target.get("type") or "") == "page"]
        if target_id:
            for target in targets:
                if str(target.get("id") or "") == target_id:
                    if str(target.get("type") or "") != "page":
                        raise RuntimeError(f"Target is not a page: {target_id}")
                    return target
            raise RuntimeError(f"Browser target not found: {target_id}")
        if not pages:
            raise RuntimeError("No page targets available from CDP")
        return pages[0]

