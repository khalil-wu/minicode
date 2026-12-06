"""User-initiated GitHub connection; tokens remain in the CLI credential store."""
from __future__ import annotations

import asyncio
import json
import logging
from contextlib import aclosing

import anyio

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from starlette.types import Scope, Receive, Send
from backend.api.i18n import bind_request_locale, get_current_locale, t_api
from backend.services.github_service import (
    GitHubCommandError, github_cli_command, github_connection_status, github_login_events,
)

router = APIRouter(dependencies=[Depends(bind_request_locale)])
logger = logging.getLogger(__name__)


class _GithubLoginResponse(StreamingResponse):
    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            with anyio.CancelScope(shield=True):
                await self.body_iterator.aclose()


@router.get("/api/github/status")
async def github_status():
    try:
        return await github_connection_status()
    except (GitHubCommandError, OSError, asyncio.TimeoutError) as exc:
        logger.warning("GitHub connection status failed: %s", exc)
        raise HTTPException(status_code=502, detail=t_api("github.status_failed")) from exc


@router.post("/api/github/login")
async def github_login():
    request_locale = get_current_locale()
    command = github_cli_command()
    if command is None:
        raise HTTPException(status_code=503, detail=t_api("github.cli_unavailable", locale=request_locale))

    async def events():
        try:
            async with aclosing(github_login_events(command)) as authorization:
                async for event in authorization:
                    yield json.dumps(event, ensure_ascii=False) + "\n"
        except (GitHubCommandError, OSError, asyncio.TimeoutError) as exc:
            logger.warning("GitHub authorization failed: %s", exc)
            yield json.dumps({"phase": "error", "message": t_api("github.login_failed", locale=request_locale)}, ensure_ascii=False) + "\n"

    return _GithubLoginResponse(events(), media_type="application/x-ndjson", headers={"Cache-Control": "no-store"})
