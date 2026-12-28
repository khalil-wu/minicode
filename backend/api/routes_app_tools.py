"""Internal `codex_app` bridge endpoint and SSH reverse-tunneled Streamable HTTP MCP endpoint."""
from __future__ import annotations

import hmac
import os
from typing import Any, Mapping

from fastapi import APIRouter, HTTPException, Request

from backend.api import _state
from backend.services.codex_app_tools_service import (
    AppToolError,
    codex_app_tool_catalog,
    execute_codex_app_tool,
    resolve_codex_app_enabled_tools,
)

router = APIRouter()


def _failed_json(name: str, result: dict[str, Any]) -> bool:
    if name not in {"attach_worktree", "get_worktree_creation_status"}:
        return False
    item = result.get("result") if name == "get_worktree_creation_status" else result
    return bool(item and (item.get("type") == "error" or item.get("registrationError") is not None))


def _require_auth(request: Request) -> None:
    from backend.api.auth import _is_runtime_authorized

    if not _is_runtime_authorized(request):
        raise HTTPException(status_code=401, detail="Unauthorized codex_app bridge request")


@router.get("/api/internal/app-tools/catalog")
async def get_codex_app_tools_catalog(request: Request) -> dict[str, Any]:
    _require_auth(request)
    ephemeral = request.headers.get("x-minicode-ephemeral", "").strip() == "1"
    is_remote = request.headers.get("x-minicode-remote", "").strip() == "1"
    allowed = resolve_codex_app_enabled_tools(ephemeral=ephemeral, is_remote=is_remote)
    tools = codex_app_tool_catalog()
    if allowed is not None:
        allowed_set = set(allowed)
        tools = [t for t in tools if t["name"] in allowed_set]
    return {"tools": tools, "ephemeral": ephemeral, "remote": is_remote}


@router.post("/api/internal/app-tools/call")
async def invoke_codex_app_tool_api(request: Request) -> dict[str, Any]:
    _require_auth(request)
    try:
        body = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid JSON body: {exc}") from exc
    if not isinstance(body, Mapping):
        raise HTTPException(status_code=400, detail="Body must be a JSON object")
    tool_name = str(body.get("name") or body.get("tool") or "").strip()
    arguments = body.get("arguments") if isinstance(body.get("arguments"), Mapping) else {}
    meta = body.get("_meta") if isinstance(body.get("_meta"), Mapping) else (body.get("meta") if isinstance(body.get("meta"), Mapping) else {})
    namespace = str(body.get("namespace") or "codex_app").strip() or "codex_app"
    ephemeral = bool(body.get("ephemeral")) or request.headers.get("x-minicode-ephemeral", "").strip() == "1"
    is_remote = bool(body.get("remote")) or request.headers.get("x-minicode-remote", "").strip() == "1"
    try:
        result = await execute_codex_app_tool(
            tool_name,
            arguments,
            meta=meta,
            namespace=namespace,
            ephemeral=ephemeral,
            is_remote=is_remote,
            ws_manager=getattr(_state, "ws_manager", None),
            bootstrap=getattr(_state, "bootstrap", None),
        )
        if _failed_json(tool_name, result):
            return {"ok": True, "result": result, "isError": True}
        return {"ok": True, "result": result}
    except AppToolError as exc:
        return {"ok": False, "error": {"code": exc.code, "message": str(exc)}}


@router.post("/mcp/codex-app")
async def streamable_http_codex_app_mcp(request: Request) -> dict[str, Any]:
    """Bearer-authenticated Streamable HTTP MCP endpoint for SSH reverse-tunneled remote hosts."""
    _require_auth(request)
    try:
        rpc = await request.json()
    except Exception as exc:
        return {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": f"Parse error: {exc}"}}
    if not isinstance(rpc, Mapping):
        return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}}
    req_id = rpc.get("id")
    method = str(rpc.get("method") or "")
    params = rpc.get("params") if isinstance(rpc.get("params"), Mapping) else {}
    ephemeral = request.headers.get("x-minicode-ephemeral", "").strip() == "1"
    is_remote = request.headers.get("x-minicode-remote", "").strip() != "0"

    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": str(params.get("protocolVersion") or "2024-11-05"),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "codex_app", "version": "1.0.0"},
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}
    if method == "tools/list":
        allowed = resolve_codex_app_enabled_tools(ephemeral=ephemeral, is_remote=is_remote)
        tools = codex_app_tool_catalog()
        if allowed is not None:
            allowed_set = set(allowed)
            tools = [t for t in tools if t["name"] in allowed_set]
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": tools}}
    if method == "tools/call":
        name = str(params.get("name") or "").strip()
        arguments = params.get("arguments") if isinstance(params.get("arguments"), Mapping) else {}
        meta = params.get("_meta") if isinstance(params.get("_meta"), Mapping) else {}
        try:
            res = await execute_codex_app_tool(
                name,
                arguments,
                meta=meta,
                namespace="codex_app",
                ephemeral=ephemeral,
                is_remote=is_remote,
                ws_manager=getattr(_state, "ws_manager", None),
                bootstrap=getattr(_state, "bootstrap", None),
            )
            import json
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": json.dumps(res, ensure_ascii=False)}],
                    "structuredContent": res,
                    "isError": _failed_json(name, res),
                },
            }
        except AppToolError as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": f"[{exc.code}] {exc}"}],
                    "isError": True,
                },
            }
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}
