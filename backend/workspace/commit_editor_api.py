"""Routes for the active Git-provided editor file, never arbitrary .git paths."""
from contextlib import aclosing

from fastapi import Depends, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from .commit_editor import commit_owner, get_commit_editor, stream_commit_editor
from .delivery import GitDeliveryRequest
from .models import WorkspaceFileCompareWriteRequest


class CloseCommitEditorRequest(BaseModel):
    discard: bool = False


def register_commit_editor_routes(router, request_service):
    @router.post("/git/commit-editor")
    async def start_commit_editor(payload: GitDeliveryRequest, request: Request):
        async def events():
            # Keep the executor lease alive throughout Git's actual editor wait.
            async with aclosing(request_service(request)) as services:
                service = await anext(services)
                async with aclosing(stream_commit_editor(service, payload, commit_owner(request))) as stream:
                    async for event in stream:
                        yield event
        return StreamingResponse(events(), media_type="application/x-ndjson")

    @router.get("/git/commit-editor/{token}")
    async def read_commit_editor(token: str, request: Request, service=Depends(request_service)):
        return await get_commit_editor(token, commit_owner(request)).snapshot()

    @router.put("/git/commit-editor/{token}")
    async def save_commit_editor(token: str, payload: WorkspaceFileCompareWriteRequest, request: Request, service=Depends(request_service)):
        return await get_commit_editor(token, commit_owner(request)).save(payload)

    @router.post("/git/commit-editor/{token}/close")
    async def close_commit_editor(token: str, payload: CloseCommitEditorRequest, request: Request, service=Depends(request_service)):
        await get_commit_editor(token, commit_owner(request)).close(payload.discard)
        return {"ok": True}
