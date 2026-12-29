"""Automatic HTML navigation waits for its original preview before submission."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import os
from types import SimpleNamespace
from urllib.parse import urlsplit

import httpx
import pytest

from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.preview import launcher
from backend.sandbox import SandboxPolicy
from backend.tools.browser_support import (
    _owned_preview_navigation_authorization, _resolved_navigation_url,
    browser_deadline, browser_submission,
)


def preview_context(workspace):
    return ToolExecutionContext(permission=PermissionContext(mode="bypass"),
        session_id="static-ready-session", conversation_id="static-ready-conversation",
        workspace_root=workspace, sandbox_policy=SandboxPolicy.bypass())


@pytest.mark.asyncio
@pytest.mark.parametrize("captured", [False, True], ids=["shell", "turn-snapshot"])
async def test_cold_html_url_returns_only_after_real_http_and_retains_original_owner(tmp_path, captured):
    workspace = tmp_path / "AI测试"
    workspace.mkdir()
    page = workspace / "图表.html"
    content = "<!doctype html><title>original preview</title><h1>STATIC_READY_ORIGINAL_OWNER</h1>"
    page.write_text(content, encoding="utf-8")
    context = preview_context(workspace)
    if captured:
        # A captured turn environment is already filtered. Keep only the host
        # paths needed by the real interpreter and its temporary files.
        names = ("PATH", "HOME", "USERPROFILE", "TMP", "TEMP", "TMPDIR",
                 "SYSTEMROOT", "COMSPEC", "PYTHONDONTWRITEBYTECODE")
        snapshot = {key: os.environ[key] for key in names if key in os.environ}
        context = replace(context, sandbox_policy=replace(context.sandbox_policy, captured_env=snapshot))
    deadline = browser_deadline.set(asyncio.get_running_loop().time() + 10)
    try:
        url, error = await _resolved_navigation_url(page.name, context)
        assert error == ""
        preview = launcher.find_preview_process(url, session_id=context.session_id,
            conversation_id=context.conversation_id, workspace_root=workspace)
        assert preview is not None
        assert preview.status == "ready" and preview.ready_event.is_set()
        assert preview.process.returncode is None
        assert preview.session_id == context.session_id
        assert preview.conversation_id == context.conversation_id
        assert preview.workspace_root == str(workspace.resolve())
        address = urlsplit(url)
        assert address.hostname == "127.0.0.1"
        prefix, _, filename = address.path.lstrip("/").partition("/")
        assert prefix and filename
        assert prefix not in preview.config.command and "--token" not in preview.config.command
        assert "env_overrides" not in preview.config.to_dict()
        if captured:
            assert context.sandbox_policy.captured_env == snapshot
        async with httpx.AsyncClient(trust_env=False) as client:
            assert (await client.get(address._replace(path="/" + filename).geturl())).status_code == 404
            response = await client.get(url)
        assert response.status_code == 200
        assert response.text == content
        assert all(prefix not in entry["line"] for entry in preview.output_tail)
        original_pid = preview.process.pid
        repeated, repeated_error = await _resolved_navigation_url(page.as_uri(), context)
        assert (repeated, repeated_error) == (url, "")
        assert launcher.find_preview_process(repeated, session_id=context.session_id,
            conversation_id=context.conversation_id, workspace_root=workspace) is preview
        assert preview.process.pid == original_pid
        authorization = _owned_preview_navigation_authorization(url, context)
        assert authorization["preview_id"] == preview.id
        assert authorization["url"] == authorization["preview_url"] == url
        assert authorization["session_id"] == context.session_id
        assert authorization["conversation_id"] == context.conversation_id
        assert _owned_preview_navigation_authorization(url,
            replace(context, conversation_id="another-conversation")) is None
    finally:
        browser_deadline.reset(deadline)
        await launcher.stop_preview_launch(session_id=context.session_id,
            conversation_id=context.conversation_id, workspace_root=workspace)
    assert launcher.running_preview_processes(session_id=context.session_id,
        conversation_id=context.conversation_id, workspace_root=workspace) == []


@pytest.fixture
def starting_preview(tmp_path, monkeypatch):
    page = tmp_path / "index.html"
    page.write_text("<!doctype html><title>controlled readiness</title>", encoding="utf-8")
    context = preview_context(tmp_path)
    preview = launcher.PreviewLaunchProcess(id="original-static-preview",
        config=launcher.PreviewLaunchConfig(name="static-original", command="controlled", cwd=str(tmp_path),
            port=49129, url="http://127.0.0.1:49129/original-token/index.html", source="static-html"),
        process=SimpleNamespace(pid=123, returncode=None), session_id=context.session_id,
        conversation_id=context.conversation_id, workspace_root=str(tmp_path.resolve()))
    monkeypatch.setattr(launcher, "_RUNNING", {preview.id: preview})

    async def start(workspace_root, file_path, **kwargs):
        assert workspace_root == context.workspace_root
        assert file_path == page
        assert kwargs["session_id"] == context.session_id
        assert kwargs["conversation_id"] == context.conversation_id
        assert kwargs["sandbox_policy"] is context.sandbox_policy
        return preview

    monkeypatch.setattr(launcher, "start_static_preview", start)
    return preview, context


def preview_http(monkeypatch, receive):
    actual_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: actual_client(
        **kwargs, transport=httpx.MockTransport(receive)))


@pytest.mark.asyncio
async def test_readiness_failure_uses_remaining_deadline_and_never_returns_stale_url(starting_preview, monkeypatch):
    preview, context = starting_preview
    requests = []

    async def receive(request):
        requests.append(str(request.url))
        return httpx.Response(503, text="Preview not listening yet")

    preview_http(monkeypatch, receive)
    deadline = browser_deadline.set(asyncio.get_running_loop().time() + .03)
    submission = {"submitted": False, "mutates": True}
    submitted = browser_submission.set(submission)
    try:
        async with asyncio.timeout(1):
            url, error = await _resolved_navigation_url("index.html", context)
    finally:
        browser_submission.reset(submitted)
        browser_deadline.reset(deadline)
    assert url == "" and "HTTP 503" in error
    assert requests and set(requests) == {preview.effective_url}
    assert preview.status == "starting" and not preview.ready_event.is_set()
    assert launcher._RUNNING[preview.id] is preview
    assert submission["submitted"] is False


@pytest.mark.asyncio
async def test_cancelled_readiness_preserves_cancellation_and_original_owner(starting_preview, monkeypatch):
    preview, context = starting_preview
    entered = asyncio.Event()
    hold = asyncio.Event()

    async def receive(request):
        assert str(request.url) == preview.effective_url
        entered.set()
        await hold.wait()
        return httpx.Response(200, text="ready")

    preview_http(monkeypatch, receive)
    task = asyncio.create_task(_resolved_navigation_url("index.html", context))
    try:
        await asyncio.wait_for(entered.wait(), timeout=1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    assert preview.status == "starting" and not preview.ready_event.is_set()
    assert launcher._RUNNING[preview.id] is preview


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["stopped", "exited", "replaced"])
async def test_original_preview_change_during_http_returns_no_stale_url(starting_preview, monkeypatch, change):
    preview, context = starting_preview
    entered = asyncio.Event()
    finish = asyncio.Event()

    async def receive(request):
        assert str(request.url) == preview.effective_url
        entered.set()
        await finish.wait()
        return httpx.Response(200, text="response from original request")

    preview_http(monkeypatch, receive)
    task = asyncio.create_task(_resolved_navigation_url("index.html", context))
    replacement = None
    try:
        await asyncio.wait_for(entered.wait(), timeout=1)
        if change == "stopped":
            preview.status = "stopped"
        elif change == "exited":
            preview.process.returncode = 1
        else:
            replacement = replace(preview, process=SimpleNamespace(pid=456, returncode=None))
            launcher._RUNNING[preview.id] = replacement
        finish.set()
        url, error = await asyncio.wait_for(task, timeout=1)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    assert url == "" and "stopped or restarted" in error
    assert not preview.ready_event.is_set()
    if replacement is not None:
        assert launcher._RUNNING[preview.id] is replacement
        assert replacement.status == "starting" and not replacement.ready_event.is_set()


@pytest.mark.asyncio
async def test_original_startup_error_is_returned_before_navigation(tmp_path, monkeypatch):
    (tmp_path / "index.html").write_text("<!doctype html>", encoding="utf-8")

    async def fail(*args, **kwargs):
        raise RuntimeError("Original preview process exited with code 17")

    monkeypatch.setattr(launcher, "start_static_preview", fail)
    url, error = await _resolved_navigation_url("index.html", preview_context(tmp_path))
    assert url == "" and "Original preview process exited with code 17" in error
