from __future__ import annotations

import json
from dataclasses import asdict
import re
from typing import Any, Literal

import anyio
from fastapi import HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from backend.async_cleanup import to_thread_cancel_safe
from backend.secret_redaction import redact_secrets

from .service import WorkspaceService


class EditorCompletionRequest(BaseModel):
    path: str
    prefix: str = Field(max_length=16000)
    suffix: str = Field(max_length=8000)
    selected: str = Field(default="", max_length=32000)
    instruction: str = Field(default="", max_length=4000)
    mode: Literal["complete", "edit"] = "complete"
    model: str = ""
    provider: str = ""
    max_tokens: int = Field(default=256, ge=32, le=4096)


class EditorNextEditRequest(BaseModel):
    path: str
    content: str = Field(max_length=32000)
    cursor_line: int = Field(default=1, ge=1)
    cursor_column: int = Field(default=1, ge=1)
    recent_edits: list[str] = Field(default_factory=list, max_length=6)
    model: str = ""
    provider: str = ""
    max_tokens: int = Field(default=512, ge=64, le=4096)


def editor_completion_response(
    service: WorkspaceService, request: EditorCompletionRequest
):
    from backend.config import load_config

    root = service.workspace_root_path()
    path = service.resolve_workspace_path(request.path)
    service.ensure_editor_file_allowed(
        root / service.normalize_workspace_relative(request.path),
        operation="read",
        resolved_path=path,
    )
    config = load_config(cwd=root)
    return _completion_response(request, config, str(path.relative_to(root)))


async def executor_editor_completion_response(service, request):
    path = await service.allowed(request.path)
    return _completion_response(request, service.application_config, service.display(path), identity=service.identity(path))


def _completion_response(request, config, file, *, identity=None):
    from backend.llm.base import LLMMessage, LLMTurnContext, SideQueryOptions
    from backend.llm.model_registry import create_session_llm
    try:
        adapter = create_session_llm(
            config, request.model or None, provider_override=request.provider or None
        )
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=422, detail=redact_secrets(str(exc))) from exc
    instruction = (
        "You complete code at the cursor. Return only the missing code, without Markdown fences, explanations, or repeating the prefix or suffix. Keep the surrounding style and indentation."
        if request.mode == "complete"
        else "You edit a selected code block. Return only the complete replacement block, without Markdown fences or explanations. Follow the user's instruction and preserve surrounding code."
    )
    content = json.dumps(
        {
            "file": file,
            "prefix": request.prefix,
            "selection": request.selected,
            "suffix": request.suffix,
            "instruction": request.instruction,
        },
        ensure_ascii=False,
    )

    async def generate():
        context = LLMTurnContext()
        try:
            text = await adapter.side_query(
                [
                    LLMMessage(role="system", content=instruction),
                    LLMMessage(role="user", content=content),
                ],
                options=SideQueryOptions(
                    operation="editor_inline_" + request.mode,
                    max_tokens=request.max_tokens,
                    disable_reasoning=True,
                    enable_prompt_cache=False,
                    preserve_whitespace=True,
                    attempt_timeout_seconds=30,
                    max_retries=0,
                ),
                turn_context=context,
            )
            if text.startswith("~~~") or text.startswith(chr(96) * 3):
                lines = text.splitlines(keepends=True)
                if len(lines) >= 2 and lines[-1].strip() == text[:3]:
                    text = "".join(lines[1:-1])
            yield json.dumps(
                {
                    "text": text,
                    "usage": asdict(context.usage),
                    "model": request.model or config.llm.model,
                    **(identity or {}),
                },
                ensure_ascii=False,
            )
        except Exception as exc:
            raw_msg = redact_secrets(str(exc)).strip()
            if isinstance(exc, TimeoutError):
                message = raw_msg or "代码预测请求超时（30 秒未收到模型响应），请重试。"
            else:
                message = raw_msg or f"{type(exc).__name__}: 代码预测失败，请重试。"
            yield json.dumps({"error": message}, ensure_ascii=False)
        finally:
            with anyio.CancelScope(shield=True):
                await adapter.aclose()

    # StreamingResponse cancels its generator (and the provider request) when
    # the editor aborts a stale completion. No agent turn or tools are started.
    return StreamingResponse(
        generate(), media_type="application/json", headers={"Cache-Control": "no-store"}
    )


_FENCE_JSON_RE = re.compile(r"^```(?:json)?\s*\n(.*?)\n```\s*$", re.DOTALL)


def _split_editor_lines(content: str) -> list[str]:
    """Split editor text into 1-indexed lines, preserving a trailing empty line after final newline."""
    if not content:
        return [""]
    lines = content.splitlines()
    if content.endswith(("\n", "\r")):
        lines.append("")
    return lines


def parse_next_edit_response(raw_text: str, original_content: str) -> dict[str, Any] | None:
    """Parse and validate a cross-line Next-Edit prediction payload."""
    text = str(raw_text or "").strip()
    if not text:
        return None
    fenced = _FENCE_JSON_RE.match(text)
    if fenced:
        text = fenced.group(1).strip()
    try:
        data = json.loads(text)
    except ValueError:
        return None
    if not isinstance(data, dict) or data.get("no_edit") is True:
        return None

    start_line = data.get("start_line")
    end_line = data.get("end_line")
    replacement = data.get("replacement")
    reason = data.get("reason", "")
    if isinstance(start_line, bool) or not isinstance(start_line, int):
        return None
    if isinstance(end_line, bool) or not isinstance(end_line, int):
        return None
    if not isinstance(replacement, str):
        return None

    lines = _split_editor_lines(original_content)
    max_line = max(1, len(lines))
    if start_line < 1 or end_line < start_line or end_line > max_line:
        return None

    original_segment = "\n".join(lines[start_line - 1 : end_line]) if lines else ""
    if replacement == original_segment:
        return None

    return {
        "start_line": start_line,
        "end_line": end_line,
        "replacement": replacement,
        "reason": str(reason or "").strip()[:160],
    }


async def editor_next_edit_response(
    service: WorkspaceService, request: EditorNextEditRequest
):
    from backend.config import load_config

    root = service.workspace_root_path()
    path = service.resolve_workspace_path(request.path)
    service.ensure_editor_file_allowed(
        root / service.normalize_workspace_relative(request.path),
        operation="read",
        resolved_path=path,
    )
    config = await to_thread_cancel_safe(load_config, cwd=root)
    return await _next_edit_response(request, config, str(path.relative_to(root)))


async def executor_editor_next_edit_response(service, request: EditorNextEditRequest):
    path = await service.allowed(request.path)
    return await _next_edit_response(
        request,
        service.application_config,
        service.display(path),
        identity=service.identity(path),
    )


async def _next_edit_response(request: EditorNextEditRequest, config, file: str, *, identity=None):
    from backend.llm.base import LLMMessage, LLMTurnContext, SideQueryOptions
    from backend.llm.model_registry import create_session_llm

    try:
        adapter = create_session_llm(
            config, request.model or None, provider_override=request.provider or None
        )
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=422, detail=redact_secrets(str(exc))) from exc

    all_lines = _split_editor_lines(request.content)
    window_size = 600
    if len(all_lines) <= window_size:
        win_start, win_end = 0, len(all_lines)
    else:
        cursor_idx = max(0, min(len(all_lines) - 1, request.cursor_line - 1))
        half = window_size // 2
        win_start = max(0, min(cursor_idx - half, len(all_lines) - window_size))
        win_end = min(len(all_lines), win_start + window_size)
    numbered_lines = "\n".join(
        f"{idx + 1}: {line}"
        for idx, line in enumerate(all_lines[win_start:win_end], start=win_start)
    )
    system_prompt = (
        "You predict the next code edit (edit, refactor, or line deletion) in the file, "
        "which may be at or away from the cursor. Return ONLY strict JSON with either "
        '{"no_edit": true} or {"start_line": int, "end_line": int, "replacement": string, "reason": string}. '
        'To delete lines start_line..end_line, set "replacement" to "". Do not include line numbers in replacement.'
    )
    user_payload = json.dumps(
        {
            "file": file,
            "cursor_line": request.cursor_line,
            "cursor_column": request.cursor_column,
            "recent_edits": request.recent_edits,
            "numbered_content": numbered_lines,
        },
        ensure_ascii=False,
    )

    context = LLMTurnContext()
    try:
        raw_text = await adapter.side_query(
            [
                LLMMessage(role="system", content=system_prompt),
                LLMMessage(role="user", content=user_payload),
            ],
            options=SideQueryOptions(
                operation="editor_next_edit",
                max_tokens=request.max_tokens,
                disable_reasoning=True,
                enable_prompt_cache=False,
                preserve_whitespace=True,
                attempt_timeout_seconds=30,
                max_retries=0,
            ),
            turn_context=context,
        )
        prediction = parse_next_edit_response(raw_text, request.content)
        return JSONResponse(
            {
                "prediction": prediction,
                "usage": asdict(context.usage),
                "model": request.model or config.llm.model,
                **(identity or {}),
            },
            headers={"Cache-Control": "no-store"},
        )
    except Exception as exc:
        raw_msg = redact_secrets(str(exc)).strip()
        if isinstance(exc, TimeoutError):
            message = raw_msg or "Next-Edit 预测请求超时（30 秒），请重试。"
        else:
            message = raw_msg or f"{type(exc).__name__}: Next-Edit 预测失败，请重试。"
        return JSONResponse(
            {"error": message},
            status_code=200,
            headers={"Cache-Control": "no-store"},
        )
    finally:
        with anyio.CancelScope(shield=True):
            await adapter.aclose()
