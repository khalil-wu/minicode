"""User-initiated GitHub connection and provider-isolated GitHub PR / GitLab MR API routes."""
from __future__ import annotations

import asyncio
import json
import logging
from contextlib import aclosing
from pathlib import Path
from typing import Any, Literal

import anyio

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from starlette.types import Scope, Receive, Send
from backend.api.i18n import bind_request_locale, get_current_locale, t_api
from backend.services.github_service import (
    GitHubCommandError,
    add_gitlab_merge_request_pending_comment,
    add_pull_request_pending_comment,
    checkout_gitlab_merge_request,
    checkout_pull_request,
    delete_gitlab_merge_request_comment,
    delete_gitlab_merge_request_pending_comment,
    delete_pull_request_comment,
    discard_gitlab_merge_request_pending_review,
    discard_pull_request_pending_review,
    get_gitlab_merge_request_detail,
    get_gitlab_merge_request_pending_review,
    get_pull_request_detail,
    get_pull_request_pending_review,
    github_cli_command,
    github_connected_instances,
    github_connection_status,
    github_login_events,
    gitlab_connected_instances,
    github_repository_context,
    gitlab_repository_context,
    list_gitlab_label_catalog,
    list_gitlab_merge_requests,
    list_pull_request_label_catalog,
    list_pull_requests,
    merge_gitlab_merge_request,
    merge_pull_request,
    post_gitlab_merge_request_comment,
    post_pull_request_comment,
    resolve_gitlab_merge_request_thread,
    resolve_pull_request_thread,
    search_gitlab_merge_request_reviewers,
    search_pull_request_reviewers,
    set_pull_request_comment_reaction,
    set_gitlab_merge_request_auto_merge,
    set_pull_request_auto_merge,
    submit_gitlab_merge_request_review,
    submit_pull_request_review,
    update_gitlab_merge_request_comment,
    update_gitlab_merge_request_description,
    update_gitlab_merge_request_labels,
    update_gitlab_merge_request_pending_comment,
    update_gitlab_merge_request_reviewers,
    update_gitlab_merge_request_state,
    update_pull_request_comment,
    update_pull_request_description,
    update_pull_request_labels,
    update_pull_request_reviewers,
    update_pull_request_state,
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


class PullRequestTargetPayload(BaseModel):
    provider: Literal["github", "gitlab"] | None = None
    host: str | None = None
    owner: str | None = None
    repo: str | None = None


class PullRequestMergePayload(BaseModel):
    method: Literal["merge", "squash", "rebase"] = "merge"
    head_sha: str | None = None
    commit_title: str | None = None
    auto_merge: bool = False
    target: PullRequestTargetPayload | None = None


class PullRequestAutoMergePayload(BaseModel):
    enabled: bool
    method: Literal["merge", "squash", "rebase"] = "merge"
    head_sha: str | None = None
    target: PullRequestTargetPayload | None = None


class PullRequestReviewPayload(BaseModel):
    event: Literal["APPROVE", "REQUEST_CHANGES", "COMMENT"]
    body: str = ""
    head_sha: str | None = None
    comments: list[dict[str, Any]] = Field(default_factory=list)
    pending_review_id: str | None = None
    publish_draft_notes: bool = False
    target: PullRequestTargetPayload | None = None


class PullRequestStatePayload(BaseModel):
    action: Literal["ready", "draft", "close", "reopen"]
    target: PullRequestTargetPayload | None = None


class PullRequestDescriptionPayload(BaseModel):
    body: str
    title: str | None = None
    target: PullRequestTargetPayload | None = None


class PullRequestLabelsPayload(BaseModel):
    add: list[str] = Field(default_factory=list)
    remove: list[str] = Field(default_factory=list)
    target: PullRequestTargetPayload | None = None


class PullRequestReviewersPayload(BaseModel):
    add: list[str] = Field(default_factory=list)
    remove: list[str] = Field(default_factory=list)
    target: PullRequestTargetPayload | None = None


class PullRequestCommentReactionPayload(BaseModel):
    emoji: str = Field(..., min_length=1, max_length=32)
    action: Literal["add", "remove"]
    comment_type: Literal["issue", "review"] = "issue"
    node_id: str | None = None
    target: PullRequestTargetPayload | None = None


class PullRequestCommentCreatePayload(BaseModel):
    body: str = Field(..., min_length=1)
    path: str | None = None
    line: int | None = None
    side: Literal["LEFT", "RIGHT"] | None = None
    start_line: int | None = None
    startLine: int | None = None
    start_side: Literal["LEFT", "RIGHT"] | None = None
    startSide: Literal["LEFT", "RIGHT"] | None = None
    subject_type: Literal["line", "file"] | None = None
    subjectType: Literal["line", "file"] | None = None
    head_sha: str | None = None
    headSha: str | None = None
    inReplyTo: str | None = None
    in_reply_to: str | None = None
    threadId: str | None = None
    thread_id: str | None = None
    discussionId: str | None = None
    discussion_id: str | None = None
    commentType: Literal["auto", "issue", "review", "discussion"] | None = None
    comment_type: Literal["auto", "issue", "review", "discussion"] | None = None
    pendingReviewId: str | None = None
    pending_review_id: str | None = None
    target: PullRequestTargetPayload | None = None


class PullRequestCommentUpdatePayload(BaseModel):
    body: str = Field(..., min_length=1)
    commentType: Literal["auto", "issue", "review", "discussion"] | None = None
    comment_type: Literal["auto", "issue", "review", "discussion"] | None = None
    discussionId: str | None = None
    discussion_id: str | None = None
    target: PullRequestTargetPayload | None = None


class PullRequestResolveThreadPayload(BaseModel):
    resolved: bool = True
    discussionId: str | None = None
    discussion_id: str | None = None
    target: PullRequestTargetPayload | None = None


def _extract_target_params(
    expected_provider: Literal["github", "gitlab"],
    *,
    query_provider: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
    body_target: PullRequestTargetPayload | None = None,
) -> tuple[str | None, str | None, str | None]:
    """Validate provider match and reconcile target identity from query params and JSON body."""
    if query_provider and query_provider != "auto" and query_provider != expected_provider:
        raise HTTPException(
            status_code=400,
            detail=f"Provider mismatch: {query_provider} requests cannot be sent to {expected_provider} endpoints.",
        )
    if body_target and body_target.provider and body_target.provider != expected_provider:
        raise HTTPException(
            status_code=400,
            detail=f"Provider mismatch: {body_target.provider} target cannot be sent to {expected_provider} endpoints.",
        )
    host = (body_target.host if body_target and body_target.host else target_host) or None
    owner = (body_target.owner if body_target and body_target.owner else target_owner) or None
    repo = (body_target.repo if body_target and body_target.repo else target_repo) or None
    if target_host and body_target and body_target.host and target_host.strip().lower() != body_target.host.strip().lower():
        raise HTTPException(status_code=400, detail="Conflicting target_host between query and request body.")
    if target_owner and body_target and body_target.owner and target_owner.strip().lower() != body_target.owner.strip().lower():
        raise HTTPException(status_code=400, detail="Conflicting target_owner between query and request body.")
    if target_repo and body_target and body_target.repo and target_repo.strip().lower() != body_target.repo.strip().lower():
        raise HTTPException(status_code=400, detail="Conflicting target_repo between query and request body.")
    return host, owner, repo


async def _resolve_trusted_workspace_root(
    request: Request,
    workspace_root: str | None,
    *,
    require_workspace: bool = False,
) -> Path | None:
    """Validate workspace root trust and session ownership consistently with workspace APIs."""
    from backend.api import _state
    from backend.workspace.trust import is_workspace_trusted

    params = request.query_params
    session_id = params.get("session_id", "").strip()
    conversation_id = params.get("conversation_id", "").strip()
    raw_root = str(workspace_root or "").strip()

    if session_id or conversation_id:
        if not session_id or not conversation_id:
            raise HTTPException(status_code=422, detail="session_id and conversation_id are required together.")
        session = _state.ws_manager.get_session(session_id) if _state.ws_manager is not None else None
        if session is None:
            raise HTTPException(status_code=404, detail="Session is not connected.")
        if conversation_id != session.active_conversation_id:
            raise HTTPException(status_code=409, detail="Workspace conversation owner is stale.")
        conversation = await asyncio.to_thread(session.conversation_repo.get_conversation_summary, conversation_id)
        if conversation is None or conversation.archived:
            raise HTTPException(status_code=404, detail="The target conversation is not available.")
        from backend.services.workspace_api_service import capture_workspace_execution

        async with capture_workspace_execution(session, conversation_id, environment_id=params.get("environment_id")) as context:
            if context is not None and context.turn_environment.is_remote:
                raise HTTPException(status_code=501, detail="Remote Pull Requests operation is unavailable.")

    if not raw_root:
        if require_workspace:
            raise HTTPException(status_code=422, detail="workspace_root is required")
        return None
    if raw_root.startswith("file:"):
        raise HTTPException(status_code=501, detail="Remote Pull Requests operation is unavailable.")
    root = Path(raw_root).expanduser().resolve()
    if not root.is_dir():
        raise HTTPException(status_code=409, detail="Workspace folder does not exist.")
    if not is_workspace_trusted(root):
        raise HTTPException(status_code=403, detail="Workspace folder is not trusted.")
    return root


def _raise_pr_error(exc: Exception) -> None:
    if isinstance(exc, HTTPException):
        raise exc
    if isinstance(exc, ValueError):
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if isinstance(exc, GitHubCommandError):
        if exc.code or exc.extra:
            detail: dict[str, Any] = {"message": str(exc)}
            if exc.code:
                detail["code"] = exc.code
            detail.update(exc.extra)
            raise HTTPException(status_code=exc.status_code, detail=detail) from exc
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    raise exc


@router.get("/api/github/status")
async def github_status():
    try:
        return await github_connection_status()
    except (GitHubCommandError, OSError, asyncio.TimeoutError) as exc:
        logger.warning("GitHub connection status failed: %s", exc)
        raise HTTPException(status_code=502, detail=t_api("github.status_failed")) from exc


@router.get("/api/code-review/instances")
async def code_review_instances(provider: Literal["github", "gitlab"] = Query(default="github")) -> dict[str, Any]:
    instances = await (gitlab_connected_instances() if provider == "gitlab" else github_connected_instances())
    return {"provider": provider, "instances": instances}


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


# ---------------------------------------------------------------------------
# GitHub Pull Request endpoints (target-isolated, full comment/review/pending lifecycle)
# ---------------------------------------------------------------------------


@router.get("/api/workspace/github/prs")
async def github_prs_list(
    request: Request,
    workspace_root: str = Query(default=""),
    state: str = Query(default="open"),
    limit: int = Query(default=30, ge=1, le=100),
    provider: Literal["github", "gitlab", "auto"] = Query(default="github"),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    root = await _resolve_trusted_workspace_root(
        request,
        workspace_root,
        require_workspace=not (target_owner and target_repo),
    )
    try:
        if provider == "gitlab":
            return await list_gitlab_merge_requests(
                root,
                state=state,
                limit=limit,
                target_host=target_host,
                target_owner=target_owner,
                target_repo=target_repo,
            )
        if provider == "auto" and root is not None and not (target_owner and target_repo):
            gh_ctx = await github_repository_context(root)
            if not gh_ctx.get("eligible"):
                gl_ctx = await gitlab_repository_context(root)
                if gl_ctx.get("eligible"):
                    return await list_gitlab_merge_requests(root, state=state, limit=limit, target_host=target_host)
        return await list_pull_requests(
            root,
            state=state,
            limit=limit,
            target_host=target_host,
            target_owner=target_owner,
            target_repo=target_repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.get("/api/workspace/github/prs/{number}")
async def github_pr_detail(
    number: int,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: Literal["github", "gitlab", "auto"] = Query(default="github"),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    root = await _resolve_trusted_workspace_root(
        request,
        workspace_root,
        require_workspace=not (target_owner and target_repo),
    )
    try:
        if provider == "gitlab":
            return await get_gitlab_merge_request_detail(
                root,
                number,
                target_host=target_host,
                target_owner=target_owner,
                target_repo=target_repo,
            )
        if provider == "auto" and root is not None and not (target_owner and target_repo):
            gh_ctx = await github_repository_context(root)
            if not gh_ctx.get("eligible"):
                gl_ctx = await gitlab_repository_context(root)
                if gl_ctx.get("eligible"):
                    return await get_gitlab_merge_request_detail(root, number, target_host=target_host)
        return await get_pull_request_detail(
            root,
            number,
            target_host=target_host,
            target_owner=target_owner,
            target_repo=target_repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/github/prs/{number}/checkout")
async def github_pr_checkout(
    number: int,
    request: Request,
    workspace_root: str = Query(..., min_length=1),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=True)
    assert root is not None
    try:
        return await checkout_pull_request(
            root,
            number,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/github/prs/{number}/merge")
async def github_pr_merge(
    number: int,
    payload: PullRequestMergePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await merge_pull_request(
            root,
            number,
            method=payload.method,
            head_sha=payload.head_sha,
            commit_title=payload.commit_title,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/github/prs/{number}/auto-merge")
async def github_pr_auto_merge(
    number: int,
    payload: PullRequestAutoMergePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await set_pull_request_auto_merge(
            root,
            number,
            enabled=payload.enabled,
            method=payload.method,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/github/prs/{number}/review")
async def github_pr_review(
    number: int,
    payload: PullRequestReviewPayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await submit_pull_request_review(
            root,
            number,
            event=payload.event,
            body=payload.body,
            head_sha=payload.head_sha,
            comments=payload.comments,
            pending_review_id=payload.pending_review_id,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/github/prs/{number}/state")
async def github_pr_state(
    number: int,
    payload: PullRequestStatePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await update_pull_request_state(
            root,
            number,
            action=payload.action,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.patch("/api/workspace/github/prs/{number}/description")
async def github_pr_description(
    number: int,
    payload: PullRequestDescriptionPayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await update_pull_request_description(
            root,
            number,
            body=payload.body,
            title=payload.title,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/github/prs/{number}/labels")
async def github_pr_labels(
    number: int,
    payload: PullRequestLabelsPayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await update_pull_request_labels(
            root,
            number,
            add=payload.add,
            remove=payload.remove,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/github/prs/{number}/reviewers")
async def github_pr_reviewers(
    number: int,
    payload: PullRequestReviewersPayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await update_pull_request_reviewers(
            root,
            number,
            add=payload.add,
            remove=payload.remove,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.get("/api/workspace/github/prs/{number}/labels/catalog")
async def github_pr_label_catalog(
    number: int,
    request: Request,
    workspace_root: str = Query(default=""),
    page: int = Query(default=1, ge=1),
    per_page: int = Query(default=100, ge=1, le=100),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github", query_provider=provider, target_host=target_host, target_owner=target_owner, target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await list_pull_request_label_catalog(
            root, page=page, per_page=per_page, target_host=host, target_owner=owner, target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.get("/api/workspace/github/prs/{number}/reviewers/search")
async def github_pr_reviewer_search(
    number: int,
    request: Request,
    workspace_root: str = Query(default=""),
    q: str = Query(default=""),
    limit: int = Query(default=20, ge=1, le=50),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github", query_provider=provider, target_host=target_host, target_owner=target_owner, target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await search_pull_request_reviewers(
            root, q, limit=limit, target_host=host, target_owner=owner, target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/github/prs/{number}/comments/{comment_id}/reactions")
async def github_pr_comment_reactions(
    number: int,
    comment_id: str,
    payload: PullRequestCommentReactionPayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await set_pull_request_comment_reaction(
            root,
            number,
            comment_id,
            emoji=payload.emoji,
            action=payload.action,
            comment_type=payload.comment_type,
            node_id=payload.node_id,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/github/prs/{number}/comments")
async def github_pr_comments_post(
    number: int,
    payload: PullRequestCommentCreatePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    raw_comment_type = payload.commentType or payload.comment_type or "auto"
    gh_comment_type = "review" if raw_comment_type == "discussion" else raw_comment_type
    try:
        return await post_pull_request_comment(
            root,
            number,
            body=payload.body,
            path=payload.path,
            line=payload.line,
            side=payload.side,
            start_line=payload.start_line if payload.start_line is not None else payload.startLine,
            start_side=payload.start_side or payload.startSide,
            subject_type=payload.subject_type or payload.subjectType,
            head_sha=payload.head_sha or payload.headSha,
            in_reply_to=payload.inReplyTo or payload.in_reply_to,
            thread_id=payload.threadId or payload.thread_id,
            comment_type=gh_comment_type,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.patch("/api/workspace/github/prs/{number}/comments/{comment_id}")
async def github_pr_comment_update(
    number: int,
    comment_id: str,
    payload: PullRequestCommentUpdatePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    raw_type = payload.commentType or payload.comment_type or "auto"
    gh_type = "review" if raw_type == "discussion" else raw_type
    try:
        return await update_pull_request_comment(
            root,
            number,
            comment_id,
            body=payload.body,
            comment_type=gh_type,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.delete("/api/workspace/github/prs/{number}/comments/{comment_id}")
async def github_pr_comment_delete(
    number: int,
    comment_id: str,
    request: Request,
    workspace_root: str = Query(default=""),
    comment_type: Literal["auto", "issue", "review", "discussion"] = Query(default="auto"),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    gh_type = "review" if comment_type == "discussion" else comment_type
    try:
        return await delete_pull_request_comment(
            root,
            number,
            comment_id,
            comment_type=gh_type,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/github/prs/{number}/comments/{comment_id}/resolve")
async def github_pr_comment_resolve(
    number: int,
    comment_id: str,
    payload: PullRequestResolveThreadPayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await resolve_pull_request_thread(
            root,
            number,
            comment_id,
            resolved=payload.resolved,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.get("/api/workspace/github/prs/{number}/pending-review")
async def github_pr_pending_review_get(
    number: int,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await get_pull_request_pending_review(
            root,
            number,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/github/prs/{number}/pending-review/comments")
async def github_pr_pending_comment_add(
    number: int,
    payload: PullRequestCommentCreatePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await add_pull_request_pending_comment(
            root,
            number,
            body=payload.body,
            path=payload.path,
            line=payload.line,
            side=payload.side,
            start_line=payload.start_line if payload.start_line is not None else payload.startLine,
            start_side=payload.start_side or payload.startSide,
            subject_type=payload.subject_type or payload.subjectType,
            head_sha=payload.head_sha or payload.headSha,
            pending_review_id=payload.pending_review_id or payload.pendingReviewId,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.patch("/api/workspace/github/prs/{number}/pending-review/comments/{comment_id}")
async def github_pr_pending_comment_update(
    number: int,
    comment_id: str,
    payload: PullRequestCommentUpdatePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await update_pull_request_comment(
            root,
            number,
            comment_id,
            body=payload.body,
            comment_type="review",
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.delete("/api/workspace/github/prs/{number}/pending-review/comments/{comment_id}")
async def github_pr_pending_comment_delete(
    number: int,
    comment_id: str,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await delete_pull_request_comment(
            root,
            number,
            comment_id,
            comment_type="review",
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.delete("/api/workspace/github/prs/{number}/pending-review")
async def github_pr_pending_review_discard(
    number: int,
    request: Request,
    workspace_root: str = Query(default=""),
    pending_review_id: str | None = Query(default=None),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "github",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await discard_pull_request_pending_review(
            root,
            number,
            pending_review_id=pending_review_id,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


# ---------------------------------------------------------------------------
# GitLab Merge Request endpoints (target-isolated, full parity with GitHub)
# ---------------------------------------------------------------------------


@router.get("/api/workspace/gitlab/mrs")
async def gitlab_mrs_list(
    request: Request,
    workspace_root: str = Query(default=""),
    state: str = Query(default="open"),
    limit: int = Query(default=30, ge=1, le=100),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await list_gitlab_merge_requests(
            root,
            state=state,
            limit=limit,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.get("/api/workspace/gitlab/mrs/{number}")
async def gitlab_mr_detail(
    number: int,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await get_gitlab_merge_request_detail(
            root,
            number,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/gitlab/mrs/{number}/checkout")
async def gitlab_mr_checkout(
    number: int,
    request: Request,
    workspace_root: str = Query(..., min_length=1),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=True)
    assert root is not None
    try:
        return await checkout_gitlab_merge_request(
            root,
            number,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/gitlab/mrs/{number}/merge")
async def gitlab_mr_merge(
    number: int,
    payload: PullRequestMergePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await merge_gitlab_merge_request(
            root,
            number,
            method=payload.method,
            auto_merge=payload.auto_merge,
            head_sha=payload.head_sha,
            commit_title=payload.commit_title,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/gitlab/mrs/{number}/auto-merge")
async def gitlab_mr_auto_merge(
    number: int,
    payload: PullRequestAutoMergePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await set_gitlab_merge_request_auto_merge(
            root,
            number,
            enabled=payload.enabled,
            method=payload.method,
            head_sha=payload.head_sha,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/gitlab/mrs/{number}/review")
async def gitlab_mr_review(
    number: int,
    payload: PullRequestReviewPayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await submit_gitlab_merge_request_review(
            root,
            number,
            event=payload.event,
            body=payload.body,
            head_sha=payload.head_sha,
            comments=payload.comments,
            publish_draft_notes=bool(payload.publish_draft_notes or payload.pending_review_id),
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/gitlab/mrs/{number}/state")
async def gitlab_mr_state(
    number: int,
    payload: PullRequestStatePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await update_gitlab_merge_request_state(
            root,
            number,
            action=payload.action,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.patch("/api/workspace/gitlab/mrs/{number}/description")
async def gitlab_mr_description(
    number: int,
    payload: PullRequestDescriptionPayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await update_gitlab_merge_request_description(
            root,
            number,
            body=payload.body,
            title=payload.title,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/gitlab/mrs/{number}/labels")
async def gitlab_mr_labels(
    number: int,
    payload: PullRequestLabelsPayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await update_gitlab_merge_request_labels(
            root,
            number,
            add=payload.add,
            remove=payload.remove,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/gitlab/mrs/{number}/reviewers")
async def gitlab_mr_reviewers(
    number: int,
    payload: PullRequestReviewersPayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await update_gitlab_merge_request_reviewers(
            root,
            number,
            add=payload.add,
            remove=payload.remove,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.get("/api/workspace/gitlab/mrs/{number}/labels/catalog")
async def gitlab_mr_label_catalog(
    number: int,
    request: Request,
    workspace_root: str = Query(default=""),
    page: int = Query(default=1, ge=1),
    per_page: int = Query(default=100, ge=1, le=100),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab", query_provider=provider, target_host=target_host, target_owner=target_owner, target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await list_gitlab_label_catalog(
            root, page=page, per_page=per_page, target_host=host, target_owner=owner, target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.get("/api/workspace/gitlab/mrs/{number}/reviewers/search")
async def gitlab_mr_reviewer_search(
    number: int,
    request: Request,
    workspace_root: str = Query(default=""),
    q: str = Query(default=""),
    limit: int = Query(default=20, ge=1, le=50),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab", query_provider=provider, target_host=target_host, target_owner=target_owner, target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await search_gitlab_merge_request_reviewers(
            root, q, limit=limit, target_host=host, target_owner=owner, target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/gitlab/mrs/{number}/comments")
async def gitlab_mr_comments_post(
    number: int,
    payload: PullRequestCommentCreatePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await post_gitlab_merge_request_comment(
            root,
            number,
            body=payload.body,
            path=payload.path,
            line=payload.line,
            side=payload.side,
            head_sha=payload.head_sha or payload.headSha,
            in_reply_to=payload.inReplyTo or payload.in_reply_to,
            discussion_id=payload.discussionId or payload.discussion_id,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.patch("/api/workspace/gitlab/mrs/{number}/comments/{comment_id}")
async def gitlab_mr_comment_update(
    number: int,
    comment_id: str,
    payload: PullRequestCommentUpdatePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await update_gitlab_merge_request_comment(
            root,
            number,
            comment_id,
            body=payload.body,
            discussion_id=payload.discussionId or payload.discussion_id,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.delete("/api/workspace/gitlab/mrs/{number}/comments/{comment_id}")
async def gitlab_mr_comment_delete(
    number: int,
    comment_id: str,
    request: Request,
    workspace_root: str = Query(default=""),
    discussion_id: str | None = Query(default=None),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await delete_gitlab_merge_request_comment(
            root,
            number,
            comment_id,
            discussion_id=discussion_id,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/gitlab/mrs/{number}/comments/{comment_id}/resolve")
async def gitlab_mr_comment_resolve(
    number: int,
    comment_id: str,
    payload: PullRequestResolveThreadPayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    disc_id = payload.discussionId or payload.discussion_id or comment_id
    try:
        return await resolve_gitlab_merge_request_thread(
            root,
            number,
            disc_id,
            resolved=payload.resolved,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.get("/api/workspace/gitlab/mrs/{number}/pending-review")
async def gitlab_mr_pending_review_get(
    number: int,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await get_gitlab_merge_request_pending_review(
            root,
            number,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.post("/api/workspace/gitlab/mrs/{number}/pending-review/comments")
async def gitlab_mr_pending_comment_add(
    number: int,
    payload: PullRequestCommentCreatePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await add_gitlab_merge_request_pending_comment(
            root,
            number,
            body=payload.body,
            path=payload.path,
            line=payload.line,
            side=payload.side,
            head_sha=payload.head_sha or payload.headSha,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.patch("/api/workspace/gitlab/mrs/{number}/pending-review/comments/{comment_id}")
async def gitlab_mr_pending_comment_update(
    number: int,
    comment_id: str,
    payload: PullRequestCommentUpdatePayload,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        body_target=payload.target,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await update_gitlab_merge_request_pending_comment(
            root,
            number,
            comment_id,
            body=payload.body,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.delete("/api/workspace/gitlab/mrs/{number}/pending-review/comments/{comment_id}")
async def gitlab_mr_pending_comment_delete(
    number: int,
    comment_id: str,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await delete_gitlab_merge_request_pending_comment(
            root,
            number,
            comment_id,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)


@router.delete("/api/workspace/gitlab/mrs/{number}/pending-review")
async def gitlab_mr_pending_review_discard(
    number: int,
    request: Request,
    workspace_root: str = Query(default=""),
    provider: str | None = Query(default=None),
    target_host: str | None = Query(default=None),
    target_owner: str | None = Query(default=None),
    target_repo: str | None = Query(default=None),
) -> dict[str, Any]:
    host, owner, repo = _extract_target_params(
        "gitlab",
        query_provider=provider,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    root = await _resolve_trusted_workspace_root(request, workspace_root, require_workspace=not (owner and repo))
    try:
        return await discard_gitlab_merge_request_pending_review(
            root,
            number,
            target_host=host,
            target_owner=owner,
            target_repo=repo,
        )
    except Exception as exc:
        _raise_pr_error(exc)
