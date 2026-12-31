"""Model-facing execute/wait tools for session-owned JavaScript cells."""
from __future__ import annotations

import base64
import json
import math
import re
from copy import deepcopy
from dataclasses import asdict, replace
from typing import Any

from backend.agent.message import AgentEvent
from backend.agent.code_execution_output import code_mode_model_output
from backend.async_cleanup import to_thread_cancel_safe
from backend.llm.source_context_metadata import source_context_metadata
from backend.mcp.result_projection import truncate_history_output, truncate_output_items
from backend.permissions.context import ToolExecutionContext
from backend.tools.base import BaseTool, ToolCallFailed, ToolResult, ToolSchema, artifact_owner_workspace_root, validate_tool_input

# Codex code-mode-protocol/src/host/mod.rs & code-mode-runtime/src/output/output_collection.rs
BOUNDED_OUTPUT_MAX_BYTES = 1024 * 1024
BOUNDED_OUTPUT_MAX_IMAGE_BYTES = 8 * 1024 * 1024
BOUNDED_OUTPUT_MAX_AUDIO_BYTES = 62 * 1024 * 1024
BOUNDED_OUTPUT_MAX_ITEMS = 32 * 1024
CODE_MODE_OMISSION_PREFIX = "[Code Mode session output limit reached: "
_OMISSION_MEDIA_RE = re.compile(
    r"discarded\s+\d+\s+text segments,\s+(\d+)\s+images,\s+(\d+)\s+audio items\]$"
)


def _is_collector_omission_item(item: dict[str, Any]) -> bool:
    return (
        isinstance(item, dict)
        and item.get("type") == "input_text"
        and isinstance(item.get("text"), str)
        and item["text"].startswith(CODE_MODE_OMISSION_PREFIX)
    )


def _omission_dropped_media(text: str) -> bool:
    match = _OMISSION_MEDIA_RE.search(text)
    if match is None:
        return False
    return int(match.group(1)) > 0 or int(match.group(2)) > 0


def _budget_code_mode_output(
    items: list[dict[str, Any]],
    *,
    status: str,
    wall_time: float,
    max_tokens: int,
    original_supported: bool,
) -> list[dict[str, Any]]:
    """Apply outer observation token budget while preserving collector omissions (output_render.rs)."""
    if not any(_is_collector_omission_item(item) for item in items):
        return code_mode_model_output(
            items,
            status=status,
            wall_time=wall_time,
            max_tokens=max_tokens,
            original_supported=original_supported,
        )
    content: list[dict[str, Any]] = []
    notices: list[tuple[int, dict[str, Any]]] = []
    dropped_media = False
    for item in items:
        if _is_collector_omission_item(item):
            if _omission_dropped_media(item["text"]):
                dropped_media = True
            notices.append((len(content), deepcopy(item)))
        else:
            copied = deepcopy(item)
            if copied.get("type") == "input_image" and copied.get("detail") == "original" and not original_supported:
                copied["detail"] = "high"
            content.append(copied)
    if dropped_media:
        budgeted_body = truncate_output_items(content, "tokens", max_tokens)
        rounded_time = math.floor(wall_time * 10 + 0.5) / 10
        header = {"type": "input_text", "text": f"{status}\nWall time {rounded_time:.1f} seconds\nOutput:\n"}
    else:
        budgeted = code_mode_model_output(
            content,
            status=status,
            wall_time=wall_time,
            max_tokens=max_tokens,
            original_supported=original_supported,
        )
        header = budgeted[0]
        budgeted_body = budgeted[1:]
    if len(budgeted_body) == len(content):
        merged = list(budgeted_body)
        for index, notice in reversed(notices):
            merged.insert(min(index, len(merged)), notice)
        return [header, *merged]
    # Outer token truncation collapsed or reduced items: preserve every collector omission notice outside the budget.
    return [header, *budgeted_body, *(notice for _, notice in notices)]


async def _present_result(result: ToolResult, context: ToolExecutionContext, max_tokens: int, operation: str) -> ToolResult:
    if result.code_mode_output is not None:
        issuing = context.model_execution
        model_info = issuing.model_info if issuing is not None else None
        settings = issuing.config.llm if issuing is not None else getattr(context.llm, "_settings", None)
        original_supported = model_info.supports_image_detail_original if model_info is not None else settings.supports_image_detail_original if settings is not None else False
        policy = model_info.truncation_policy if model_info is not None else getattr(settings, "truncation_policy", None)
        if policy is None:
            policy = source_context_metadata(context.llm.model_id().rsplit("/", 1)[-1])["truncation_policy"]
        native = _budget_code_mode_output(
            result.code_mode_output,
            status=result.runtime_metadata["code_mode_status"],
            wall_time=result.runtime_metadata["code_mode_wall_time_seconds"],
            max_tokens=max_tokens,
            original_supported=original_supported,
        )
        omission_notices = [item for item in native if _is_collector_omission_item(item)]
        truncated = truncate_history_output(native, policy)
        if omission_notices and not any(_is_collector_omission_item(item) for item in truncated):
            truncated = [*truncated, *omission_notices]
        result = replace(result, code_mode_output=truncated)
    # The UI receipt preserves leaf provenance separately from the ordered
    # model body. A large display receipt points to its original artifact.
    max_chars = max_tokens * 4
    if len(result.content) > max_chars:
        artifact_id = await to_thread_cancel_safe(context.artifact_store.save, result.content, source="tool_exec.output",
            conversation_id=context.conversation_id, workspace_root=artifact_owner_workspace_root(context))
        report = result.runtime_metadata["code_cell"]
        # The wire report is one JSON line even when text() emitted source code.
        # Truncate the selected output, not that envelope: line truncation of the
        # envelope otherwise discards every useful byte of a long tool result.
        output = "\n".join([*([report["error"]] if report.get("error") else []), *report.get("output", [])])
        preview = {"cell_id": report["cell_id"], "status": report["status"], "artifact_id": artifact_id,
                   "output_preview": ""}
        marker = "\n... [truncated; full output in artifact] ...\n"
        preview["output_preview"] = marker
        encoded = json.dumps(preview, ensure_ascii=False)
        # JSON escaping also consumes the caller's budget (quotes, newlines,
        # control characters). Fit both ends without cutting the wire envelope.
        low, high = 0, min(len(output), max_chars)
        while low < high:
            keep = (low + high + 1) // 2
            head, tail = keep - keep // 3, keep // 3
            preview["output_preview"] = output[:head] + marker + (output[-tail:] if tail else "")
            candidate = json.dumps(preview, ensure_ascii=False)
            if len(candidate) <= max_chars:
                low, encoded = keep, candidate
            else:
                high = keep - 1
        result = replace(result, content=encoded, artifact_id=artifact_id)
    presented_images = []
    for image in result.images:
        image_bytes = len(base64.b64decode(image["data"], validate=True))
        owner = {"conversation_id": context.conversation_id, "workspace_root": artifact_owner_workspace_root(context)}
        artifact_id = image.get("artifact_id")
        if artifact_id:
            meta = await to_thread_cancel_safe(context.artifact_store.get_meta, artifact_id, **owner)
            original = await to_thread_cancel_safe(context.artifact_store.get, artifact_id, **owner)
            if meta is None or meta.type != "image" or meta.media_type != image["media_type"] or original != image["data"]:
                artifact_id = None
        if not artifact_id:
            artifact_id = await to_thread_cancel_safe(context.artifact_store.save, image["data"], source="tool_exec.image", type="image",
                media_type=image["media_type"], **owner)
        presented_images.append({**image, "artifact_id": artifact_id})
        await context.run_context.publish_nested_event(AgentEvent("artifact.preview", {
            "artifact_id": artifact_id, "conversation_id": context.conversation_id,
            "message_id": str(context.metadata.get("assistant_message_id") or ""),
            "kind": "image", "media_type": image["media_type"],
            "summary": "生成图片" if image.get("source") == "image_generation" else "代码执行图片输出",
            "bytes": image_bytes,
            "source": image.get("source", "tool"),
            **({"tool_call_id": image.get("tool_call_id") or context.tool_call_id} if image.get("tool_call_id") or context.tool_call_id else {}),
            "operation": image.get("operation") or operation,
            **({"call_source": image["call_source"]} if image.get("call_source") else
               {"call_source": asdict(context.source_for_call(context.tool_call_id))} if context.source_for_call(context.tool_call_id).kind != "direct" else {}),
        }))
    return replace(result, images=presented_images) if presented_images else result


_CODE_MODE_PRAGMA_PREFIX = "// @exec:"
_CODE_MODE_PRAGMA_ALLOWED_KEYS = frozenset({"yield_time_ms", "max_output_tokens"})
_MAX_JS_SAFE_INTEGER = 9007199254740991


def parse_exec_source(raw_code: Any) -> tuple[str, dict[str, int], str | None]:
    """Parse optional leading `// @exec: {...}` pragma matching Codex description.rs."""
    if not isinstance(raw_code, str) or not raw_code.strip():
        return (
            "",
            {},
            'exec expects raw JavaScript source text (non-empty). Provide JS only, optionally with first-line `// @exec: {"yield_time_ms": 10000, "max_output_tokens": 1000}`.',
        )
    first_line, sep, rest = raw_code.partition("\n")
    trimmed = first_line.lstrip()
    if not trimmed.startswith(_CODE_MODE_PRAGMA_PREFIX):
        return raw_code, {}, None
    if not sep or not rest.strip():
        return "", {}, "exec pragma must be followed by JavaScript source on subsequent lines"
    directive = trimmed[len(_CODE_MODE_PRAGMA_PREFIX):].strip()
    if not directive:
        return (
            "",
            {},
            "exec pragma must be a JSON object with supported fields `yield_time_ms` and `max_output_tokens`",
        )
    try:
        parsed = json.loads(directive)
    except json.JSONDecodeError as exc:
        return (
            "",
            {},
            f"exec pragma must be valid JSON with supported fields `yield_time_ms` and `max_output_tokens`: {exc}",
        )
    if not isinstance(parsed, dict):
        return (
            "",
            {},
            "exec pragma must be a JSON object with supported fields `yield_time_ms` and `max_output_tokens`",
        )
    options: dict[str, int] = {}
    for key, value in parsed.items():
        if key not in _CODE_MODE_PRAGMA_ALLOWED_KEYS:
            return (
                "",
                {},
                f"exec pragma only supports `yield_time_ms` and `max_output_tokens`; got `{key}`",
            )
        if value is None:
            continue
        if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= _MAX_JS_SAFE_INTEGER:
            return (
                "",
                {},
                f"exec pragma field `{key}` must be a non-negative safe integer",
            )
        options[key] = value
    return rest, options, None


class ToolExecTool(BaseTool):
    name = "tool_exec"
    read_only = True
    orchestrates_tools = True
    idempotent = False
    max_result_chars = None
    description = (
        "Run JavaScript to compose tools and filter results before showing them to the model. "
        "Use await tools.name(args), Promise.all/allSettled for independent calls, and text(value), image(image_block), or audio(audio_block) for selected output. "
        "image(imageUrlOrItem, detail?) accepts a base64 data URL, {image_url, detail?}, or an MCP image block; detail is auto, low, high, or original. "
        "The second detail argument overrides embedded detail, including MCP _meta[\"codex/imageDetail\"]; the default is high. "
        "generatedImage({image_url, output_hint?}) publishes an image-generation result. "
        "audio accepts an audio data URL, {audio_url}, or an MCP audio block from result.content; clips shorter than 25 ms are omitted. "
        "Selected image/audio items are returned as native model content in their original order and preserved for user playback. "
        "MCP tools return their complete public CallToolResult with content, structuredContent and isError. ALL_TOOLS lists available tool declarations. "
        "Every nested call still requires the normal tool permission and budget. No filesystem, network, process or imports are available in JavaScript. "
        "store/load retain JSON values for later cells in this session; cells have fresh globals. "
        "Use tool_wait only after the result says Script running with cell ID; a yielded cell continues executing. "
        "For independent long tasks, emit each result as it finishes: await Promise.all(jobs.map(async job => text(await job))). "
        "Await every tool promise; unawaited calls are discarded. "
        "Supports setTimeout, clearTimeout, notify, yield_control and exit. Limits: 10 seconds of JavaScript execution, 128 MiB heap, 8 MiB stored values. "
        "An optional first line // @exec: {\"yield_time_ms\":10000,\"max_output_tokens\":1000} sets polling/output options for raw-code calls. "
        "The direct output token budget defaults to 10000 tokens."
    )

    def is_concurrency_safe(self, args=None):
        return False

    def get_schema(self) -> ToolSchema:
        return ToolSchema(self.name, self.description, {
            "type": "object", "additionalProperties": False,
            "properties": {"code": {"type": "string", "minLength": 1, "maxLength": 128000,
                                      "description": "JavaScript with awaited tools.name(args) calls; use text/image/audio to return output."},
                "yield_time_ms": {"type": "integer", "minimum": 0, "maximum": 9007199254740991,
                                  "description": "Milliseconds to wait before yielding a running cell_id; default 10000."},
                "max_output_tokens": {"type": "integer", "minimum": 0, "maximum": 9007199254740991,
                              "description": "Token budget for direct output; default 10000."}},
            "required": ["code"],
        }, freeform={"input_field": "code", "description": self.description, "format": {"type": "text"}})

    async def execute(self, args, context: ToolExecutionContext | None = None) -> ToolResult:
        if context is None or context.run_context is None or context.run_context.code_execution is None:
            return ToolResult(f"{self.name} requires a QueryEngine-owned code runtime.", is_error=True, status="failed")
        parsed_code, pragma_options, pragma_error = parse_exec_source(args.get("code"))
        if pragma_error:
            return ToolResult(
                pragma_error,
                is_error=True,
                status="failed",
                tool_call_outcome=ToolCallFailed(handler_executed=True),
            )
        merged_args = {**args, **pragma_options, "code": parsed_code}
        if pragma_options:
            error = validate_tool_input(self, merged_args)
            if error:
                return ToolResult(
                    error,
                    is_error=True,
                    status="failed",
                    tool_call_outcome=ToolCallFailed(handler_executed=True),
                )
        max_output_tokens = merged_args.get("max_output_tokens", 10000)
        default_yield_time_ms = 10000
        if self.name == "exec":
            from backend.tools.source_code_mode import DEFAULT_EXEC_YIELD_TIME_MS
            from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY
            active_policy = context.metadata.get(ACTIVE_TOOLSET_POLICY_METADATA_KEY)
            default_yield_time_ms = getattr(active_policy, "default_exec_yield_time_ms", DEFAULT_EXEC_YIELD_TIME_MS)
        result = await context.run_context.code_execution.execute(
            merged_args["code"],
            context,
            yield_time_ms=merged_args.get("yield_time_ms", default_yield_time_ms),
            max_output_tokens=max_output_tokens,
            tool_name=self.name,
        )
        return await _present_result(result, context, max_output_tokens, self.name)


class ExecTool(ToolExecTool):
    """Canonical Code Mode entry point, sharing the session runtime."""

    name = "exec"
    policy_aliases = ("tool_exec",)
    from backend.tools.source_code_mode import build_exec_description as _build_description
    description = _build_description()

    def get_schema(self) -> ToolSchema:
        from backend.tools.source_code_mode import EXEC_GRAMMAR
        return ToolSchema(self.name, self.description, {"type": "object", "additionalProperties": False,
            "properties": {"code": {"type": "string"},
                "yield_time_ms": {"type": "integer", "minimum": 0, "maximum": _MAX_JS_SAFE_INTEGER},
                "max_output_tokens": {"type": "integer", "minimum": 0, "maximum": _MAX_JS_SAFE_INTEGER}},
            "required": ["code"]}, freeform={"input_field": "code", "description": self.description,
                "format": {"type": "grammar", "syntax": "lark", "definition": EXEC_GRAMMAR}})

    def model_schema_for_policy(self, policy) -> ToolSchema:
        schema = self.get_schema()
        description = self.model_description_for_policy(policy)
        return replace(schema, description=description, freeform={**schema.freeform, "description": description})

    def model_description_for_policy(self, policy) -> str:
        from backend.tools.source_code_mode import build_exec_description
        return build_exec_description(policy)


class ToolWaitTool(BaseTool):
    name = "tool_wait"
    read_only = True
    orchestrates_tools = True
    idempotent = False
    max_result_chars = None
    description = "Read new output or completion from a yielded tool_exec cell. Use only after tool_exec returns Script running with cell ID. Use the exact cell_id; terminate=true stops that cell and drains nested tools. Each wait returns only new output, or the final completion or termination. max_tokens defaults to 10000."

    def is_concurrency_safe(self, args=None):
        return False

    def get_schema(self) -> ToolSchema:
        exec_name = "exec" if self.name == "wait" else "tool_exec"
        return ToolSchema(self.name, self.description, {"type": "object", "additionalProperties": False,
            "properties": {"cell_id": {"type": "string", "description": f"Exact running cell_id returned by {exec_name} or {self.name}."},
                "yield_time_ms": {"type": "integer", "minimum": 0, "maximum": 9007199254740991,
                                  "description": "Milliseconds to wait for new output; default 10000."},
                "terminate": {"type": "boolean", "description": "Stop this cell and its pending tool calls; default false."},
                "max_tokens": {"type": "integer", "minimum": 0, "maximum": 9007199254740991,
                              "description": "Output token budget for this wait; default 10000."}},
            "required": ["cell_id"]})

    async def execute(self, args, context: ToolExecutionContext | None = None) -> ToolResult:
        if context is None or context.run_context is None or context.run_context.code_execution is None:
            return ToolResult(f"{self.name} requires a QueryEngine-owned code runtime.", is_error=True, status="failed")
        result = await context.run_context.code_execution.wait(
            args["cell_id"], yield_time_ms=args.get("yield_time_ms", 10000), terminate=args.get("terminate", False),
            **({"native_wait": True} if self.name == "wait" else {}))
        return await _present_result(result, context, args.get("max_tokens", 10000), self.name)


class WaitTool(ToolWaitTool):
    """Canonical incremental wait, sharing the session runtime."""

    name = "wait"
    policy_aliases = ("tool_wait",)
    from backend.tools.source_code_mode import wait_description as _build_description
    description = _build_description()

    def get_schema(self) -> ToolSchema:
        from backend.tools.source_code_mode import wait_parameters
        return ToolSchema(self.name, self.description, wait_parameters())

    def model_schema(self) -> ToolSchema:
        return self.get_schema()

    def get_execution_schema(self) -> ToolSchema:
        schema = self.get_schema()
        properties = deepcopy(schema.parameters["properties"])
        for name in ("yield_time_ms", "max_tokens"):
            properties[name] = {"type": ["integer", "null"] if name == "max_tokens" else "integer",
                "minimum": 0, "maximum": 2**64 - 1}
        return replace(schema, parameters={**schema.parameters, "properties": properties})

    def validate_input(self, args) -> str:
        for name in ("yield_time_ms", "max_tokens"):
            value = args.get(name)
            if value is not None and type(value) is not int:
                return f"{name} must be an unsigned integer"
        return ""

    def model_schema_for_policy(self, policy) -> ToolSchema:
        from backend.tools.source_code_mode import wait_parameters
        return replace(self.get_schema(), description=self.model_description_for_policy(policy), parameters=wait_parameters(policy))

    def model_description_for_policy(self, policy) -> str:
        from backend.tools.source_code_mode import wait_description
        return wait_description(policy)

    async def execute(self, args, context: ToolExecutionContext | None = None) -> ToolResult:
        return await super().execute({**args, "max_tokens": 10000 if args.get("max_tokens") is None else args["max_tokens"]}, context)
