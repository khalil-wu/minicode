"""Ordinary visualizations use real thread attachments, files and resources."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import errno
import json
from pathlib import Path
from types import SimpleNamespace

from fastapi import FastAPI
import httpx
import pytest
import pytest_asyncio

from backend.api import _state
from backend.api.routes_visualizations import router
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.conversations.repository import ConversationLifecycleBusyError, ConversationRepository
from backend.conversations.turn_environment_state import TurnEnvironmentState
from backend.conversations.visualization_state import VisualizationStateStore
from backend.services.visualization_service import InvalidVisualizationRequest, read_visualization
from backend.tests.executor.test_executor_editor_api import editor_server
from backend.tests.executor.test_executor_tool_admission import executor_host
from backend.tests.preview.test_visualization_roots import local_turn, prepare
from backend.workspace.executor_paths import ExecutorPath
from backend.ws.execution_context import ConversationExecutionRegistry


def config_stack(fixture, *, writable_roots=()):
    return ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(fixture.workspace.parent / "config.toml")), {
        "sandbox_workspace_write": {"exclude_slash_tmp": True, "exclude_tmpdir_env_var": True,
            "writable_roots": list(writable_roots)},
    }),))


@pytest_asyncio.fixture
async def visualization_thread(local_turn):
    fixture = local_turn
    fixture.stack = config_stack(fixture)
    await prepare(fixture)
    registry = ConversationExecutionRegistry()
    runtime = registry.thread_runtime(fixture.repository.store_instance_id(), fixture.record.id)
    runtime.thread_environments = fixture.run.thread_environments
    fixture.session = SimpleNamespace(session_id="original-session", is_connected=True, connection_generation=1,
        conversation_repo=fixture.repository, environment_manager=fixture.manager,
        ws_manager=SimpleNamespace(execution_contexts=registry),
        config=SimpleNamespace(config_layer_stack=fixture.stack), permission_checker=None, background_manager=None,
        permission_context_for_conversation=lambda conversation, **_: replace(fixture.permission,
            conversation_id=conversation.id))
    fixture.registry = registry
    fixture.directory = Path(ExecutorPath.parse(
        fixture.repository.get_conversation_summary(fixture.record.id).visualization_directory_uri).native)
    yield fixture


async def read(fixture, path, *, thread_id=None, turn_id=None, environment_id=None, assert_current=lambda: None):
    return await read_visualization(fixture.session, thread_id=thread_id or fixture.record.id,
        path=str(path), turn_id=turn_id, environment_id=environment_id, assert_current=assert_current)


@pytest_asyncio.fixture
async def api(visualization_thread, monkeypatch):
    fixture = visualization_thread
    fixture.sessions = {fixture.session.session_id: fixture.session}
    monkeypatch.setattr(_state, "ws_manager", SimpleNamespace(get_session=fixture.sessions.get))
    app = FastAPI()
    app.include_router(router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        fixture.client = client
        yield fixture


@pytest.mark.asyncio
async def test_persisted_uri_reads_after_host_root_moves_and_retains_utf8_replacement(visualization_thread, monkeypatch):
    fixture = visualization_thread
    file = fixture.directory / "actual-chart.html"
    file.write_bytes(b"<html>\xff\xf0\x9f\x93\x88</html>")
    monkeypatch.setattr("backend.config_helpers.STATE_ROOT", fixture.state_root / "moved")
    result = await read(fixture, file.name)
    assert result == {"contents": "<html>\ufffd\U0001f4c8</html>", "path": str(file)}
    assert not fixture.backend.filesystem.files
    assert not (fixture.state_root / "moved").exists()


@pytest.mark.parametrize("size", [5_000_000, 5_000_001])
@pytest.mark.asyncio
async def test_metadata_and_stream_have_the_native_exact_byte_limit(visualization_thread, size):
    fixture = visualization_thread
    file = fixture.directory / "bounded.html"
    file.write_bytes(b"x" * size)
    result = await read(fixture, file.name)
    assert (result is None) is (size > 5_000_000)
    if result is not None:
        assert len(result["contents"]) == size
    assert not fixture.backend.filesystem.files


@pytest.mark.asyncio
async def test_stream_limit_closes_the_original_handle_after_file_outgrows_stat(visualization_thread, monkeypatch):
    fixture = visualization_thread
    file = fixture.directory / "growing.html"
    file.write_bytes(b"x" * 5_000_001)
    stat = fixture.backend.filesystem.get_metadata
    async def stale_stat(uri, **options):
        metadata = await stat(uri, **options)
        return {**metadata, "size": 1} if uri == file.as_uri() else metadata
    monkeypatch.setattr(fixture.backend.filesystem, "get_metadata", stale_stat)
    assert await read(fixture, file.name) is None
    assert not fixture.backend.filesystem.files


@pytest.mark.parametrize("path", ["Uppercase.html", "a_b.html", "../chart.html", "sub/chart.html", "chart.html/", "chart.htm"])
@pytest.mark.asyncio
async def test_relative_requests_are_native_html_basenames(visualization_thread, path):
    with pytest.raises(InvalidVisualizationRequest):
        await read(visualization_thread, path)


@pytest.mark.asyncio
async def test_absolute_workspace_read_is_authorized_by_the_actual_thread(visualization_thread):
    fixture = visualization_thread
    file = fixture.workspace / "workspace-chart.html"
    file.write_text("actual workspace", encoding="utf-8")
    result = await read(fixture, file)
    assert result == {"contents": "actual workspace", "path": str(file)}
    with pytest.raises(InvalidVisualizationRequest):
        await read(fixture, str(fixture.workspace) + "/../workspace/workspace-chart.html")


@pytest.mark.parametrize("link_kind", ["file", "ancestor"])
@pytest.mark.asyncio
async def test_no_follow_metadata_rejects_file_and_ancestor_symlinks(visualization_thread, link_kind):
    fixture = visualization_thread
    target = fixture.workspace / "real"
    target.mkdir()
    (target / "linked.html").write_text("keep outside target", encoding="utf-8")
    if link_kind == "file":
        file = fixture.directory / "linked.html"
        file.symlink_to(target / "linked.html")
    else:
        link = fixture.workspace / "linked-directory"
        link.symlink_to(target, target_is_directory=True)
        file = link / "linked.html"
    with pytest.raises(OSError) as refused:
        await read(fixture, file)
    assert refused.value.errno in {errno.EINVAL, errno.ELOOP, errno.ENOTDIR}
    assert not fixture.backend.filesystem.files


@pytest.mark.asyncio
async def test_missing_first_directory_uses_the_native_second_root(visualization_thread, monkeypatch):
    fixture = visualization_thread
    moved = fixture.state_root / "current"
    monkeypatch.setattr("backend.config_helpers.STATE_ROOT", moved)
    from backend.agent.visualization_roots import local_visualization_directory_uri
    summary = fixture.repository.get_conversation_summary(fixture.record.id)
    current = Path(ExecutorPath.parse(local_visualization_directory_uri(summary, moved)).native)
    current.mkdir(parents=True)
    (current / "current.html").write_text("second actual root", encoding="utf-8")
    assert await read(fixture, "current.html") == {"contents": "second actual root", "path": str(current / "current.html")}


@pytest.mark.parametrize("failure", [PermissionError(errno.EACCES, "real denied"), RuntimeError("actual transport failure")])
@pytest.mark.asyncio
async def test_only_not_found_errors_fall_through_to_another_directory(visualization_thread, monkeypatch, failure):
    fixture = visualization_thread
    stat = fixture.backend.filesystem.get_metadata
    async def denied(uri, **options):
        if uri == (fixture.directory / "denied.html").as_uri():
            raise failure
        return await stat(uri, **options)
    monkeypatch.setattr(fixture.backend.filesystem, "get_metadata", denied)
    with pytest.raises(type(failure), match="real denied|actual transport failure"):
        await read(fixture, "denied.html")


@pytest.mark.asyncio
async def test_source_thread_read_remains_available_when_archived(visualization_thread):
    fixture = visualization_thread
    file = fixture.directory / "archived.html"
    file.write_text("archived resource", encoding="utf-8")
    fixture.repository.set_archived(fixture.record.id, True)
    assert (await read(fixture, file.name))["contents"] == "archived resource"


@pytest.mark.asyncio
async def test_read_keeps_source_lifecycle_until_the_original_file_finishes(visualization_thread, monkeypatch):
    fixture = visualization_thread
    file = fixture.directory / "held.html"
    file.write_text("held actual file", encoding="utf-8")
    entered, release = asyncio.Event(), asyncio.Event()
    open_file = fixture.backend.filesystem.open
    async def held_open(*args, **options):
        entered.set()
        await release.wait()
        return await open_file(*args, **options)
    monkeypatch.setattr(fixture.backend.filesystem, "open", held_open)
    task = asyncio.create_task(read(fixture, file.name))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        with pytest.raises(ConversationLifecycleBusyError):
            fixture.repository.delete_conversation(fixture.record.id)
    finally:
        release.set()
        await task
    assert not fixture.backend.filesystem.files


@pytest.mark.asyncio
async def test_cancelled_read_releases_its_handle_and_lifecycle(visualization_thread, monkeypatch):
    fixture = visualization_thread
    file = fixture.directory / "cancelled.html"
    file.write_text("actual cancellation", encoding="utf-8")
    entered = asyncio.Event()
    open_file = fixture.backend.filesystem.open
    async def held_open(*args, **options):
        handle = await open_file(*args, **options)
        read_block = handle.read_block
        async def held_block(*args, **options):
            entered.set()
            await asyncio.Event().wait()
            return await read_block(*args, **options)
        monkeypatch.setattr(handle, "read_block", held_block)
        return handle
    monkeypatch.setattr(fixture.backend.filesystem, "open", held_open)
    task = asyncio.create_task(read(fixture, file.name))
    await asyncio.wait_for(entered.wait(), 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not fixture.backend.filesystem.files
    with fixture.repository.conversation_lifecycle(fixture.record.id):
        pass


@pytest.mark.asyncio
async def test_historical_writable_roots_use_saved_real_turn_params(visualization_thread):
    fixture = visualization_thread
    previous_root = fixture.workspace.parent / "previous-root"
    previous_root.mkdir()
    file = previous_root / "previous.html"
    file.write_text("actual earlier writable root", encoding="utf-8")
    fixture.stack = config_stack(fixture, writable_roots=(str(previous_root),))
    earlier = await prepare(fixture)
    turns = TurnEnvironmentState(fixture.repository)
    turns.save(fixture.record.id, "earlier-turn", earlier)
    fixture.stack = config_stack(fixture)
    fixture.session.config.config_layer_stack = fixture.stack
    later = await prepare(fixture)
    turns.save(fixture.record.id, "latest-turn", later)
    assert (await read(fixture, file, turn_id="earlier-turn"))["contents"] == "actual earlier writable root"
    with pytest.raises(InvalidVisualizationRequest):
        await read(fixture, file, turn_id="latest-turn")
    with pytest.raises(InvalidVisualizationRequest):
        await read(fixture, file, turn_id="unknown-turn")


@pytest.mark.asyncio
async def test_fork_can_read_its_ancestor_resource_and_unrelated_thread_cannot(visualization_thread):
    fixture = visualization_thread
    file = fixture.directory / "ancestor.html"
    file.write_text("actual ancestor", encoding="utf-8")
    child = fixture.repository.clone_conversation(fixture.record.id)
    assert (await read(fixture, file, thread_id=child.id))["contents"] == "actual ancestor"
    unrelated = fixture.repository.create_conversation(title="Unrelated", workspace_root=str(fixture.workspace))
    with pytest.raises(InvalidVisualizationRequest):
        await read(fixture, file, thread_id=unrelated.id)


@pytest.mark.asyncio
async def test_fork_resolution_uses_the_canonical_host_boundary(visualization_thread, monkeypatch):
    fixture = visualization_thread
    file = fixture.directory / "canonical.html"
    file.write_text("actual canonical ancestor", encoding="utf-8")
    alias = fixture.workspace.parent / "state-alias"
    alias.symlink_to(fixture.state_root, target_is_directory=True)
    monkeypatch.setattr("backend.config_helpers.STATE_ROOT", alias)
    child = fixture.repository.clone_conversation(fixture.record.id)
    result = await read(fixture, file, thread_id=child.id)
    assert result == {"contents": "actual canonical ancestor", "path": str(file)}


@pytest.mark.asyncio
async def test_fork_cycle_does_not_authorize_an_unrelated_resource(visualization_thread):
    fixture = visualization_thread
    unrelated = fixture.repository.create_conversation(title="Unrelated", workspace_root=str(fixture.workspace))
    from backend.agent.visualization_roots import local_visualization_directory_uri
    directory = Path(ExecutorPath.parse(local_visualization_directory_uri(unrelated, fixture.state_root)).native)
    directory.mkdir(parents=True)
    file = directory / "unrelated.html"
    file.write_text("unrelated actual resource", encoding="utf-8")
    child = fixture.repository.clone_conversation(fixture.record.id)
    fixture.repository._mutate_meta(fixture.record.id, lambda row: (
        setattr(row, "parent_conversation_id", child.id), setattr(row, "fork_id", "actual-cycle")), touch_updated_at=False)
    with pytest.raises(InvalidVisualizationRequest):
        await read(fixture, file, thread_id=child.id)


@pytest.mark.parametrize("change", ["disconnect", "generation", "session", "repository"])
@pytest.mark.asyncio
async def test_route_result_requires_the_original_connected_session(api, monkeypatch, change):
    fixture = api
    file = fixture.directory / "lifetime.html"
    file.write_text("original file", encoding="utf-8")
    open_file = fixture.backend.filesystem.open
    async def change_lifetime(*args, **options):
        handle = await open_file(*args, **options)
        if change == "disconnect":
            fixture.session.is_connected = False
        elif change == "generation":
            fixture.session.connection_generation += 1
        elif change == "session":
            fixture.sessions[fixture.session.session_id] = SimpleNamespace(is_connected=True)
        else:
            fixture.session.conversation_repo = ConversationRepository(fixture.workspace.parent / "different-store")
        return handle
    monkeypatch.setattr(fixture.backend.filesystem, "open", change_lifetime)
    response = await fixture.client.post("/api/visualizations/read", params={"session_id": fixture.session.session_id},
        json={"thread_id": fixture.record.id, "path": file.name})
    assert response.status_code == 409
    assert not fixture.backend.filesystem.files


@pytest.mark.asyncio
async def test_route_does_not_accept_renderer_sandbox_or_active_chat_fallback(api):
    fixture = api
    body = {"thread_id": fixture.record.id, "path": "actual.html", "writableRoots": [str(fixture.workspace.parent)]}
    response = await fixture.client.post("/api/visualizations/read", params={"session_id": fixture.session.session_id}, json=body)
    assert response.status_code == 422
    body.pop("writableRoots")
    assert (await fixture.client.post("/api/visualizations/read", json=body)).status_code == 422
    body["thread_id"] = "conv_missing_source"
    assert (await fixture.client.post("/api/visualizations/read", params={"session_id": fixture.session.session_id}, json=body)).status_code == 404


@pytest.mark.asyncio
async def test_oversize_metadata_result_still_requires_the_original_session(api, monkeypatch):
    fixture = api
    file = fixture.directory / "oversize.html"
    file.write_bytes(b"x" * 5_000_001)
    stat = fixture.backend.filesystem.get_metadata
    async def rebind(uri, **options):
        metadata = await stat(uri, **options)
        if uri == file.as_uri():
            fixture.session.connection_generation += 1
        return metadata
    monkeypatch.setattr(fixture.backend.filesystem, "get_metadata", rebind)
    response = await fixture.client.post("/api/visualizations/read", params={"session_id": fixture.session.session_id},
        json={"thread_id": fixture.record.id, "path": file.name})
    assert response.status_code == 409
    assert not fixture.backend.filesystem.files


@pytest.mark.parametrize("executor_host", ["source"], indirect=True)
@pytest.mark.asyncio
async def test_source_read_uses_its_actual_executor_file_and_retains_no_controller_authority(editor_server):
    server = editor_server
    file = server.host.workspace / "source-chart.html"
    file.write_text("actual Source executor", encoding="utf-8")
    (server.view / file.name).write_text("controller must remain untouched", encoding="utf-8")
    result = await read_visualization(server.session, thread_id=server.params["conversation_id"],
        path=str(file), turn_id=None, environment_id=server.params["environment_id"], assert_current=lambda: None)
    assert result == {"contents": "actual Source executor", "path": str(file)}
    assert (server.view / file.name).read_text() == "controller must remain untouched"
    assert not server.host.environments.primary().environment.client.files


@pytest.mark.asyncio
async def test_display_state_is_independent_from_source_host_and_private_content(api):
    fixture = api
    display = fixture.repository.clone_conversation(fixture.record.id)
    identity = {"thread_id": display.id, "host_id": "local", "path": str(fixture.directory / "display.html")}
    params = {"session_id": fixture.session.session_id}
    state = {"modelContent": {"selected": "public"}, "privateContent": {"secret": "private"}, "extra": "private extra"}
    before = fixture.repository.get_conversation(display.id)
    assert (await fixture.client.post("/api/visualizations/state/save", params=params,
        json={**identity, "state": state})).json() == {"ok": True}
    assert (await fixture.client.post("/api/visualizations/state/load", params=params, json=identity)).json() == {"state": state}
    assert (await fixture.client.post("/api/visualizations/state/load", params=params,
        json={**identity, "thread_id": fixture.record.id})).json() == {"state": None}
    assert (await fixture.client.post("/api/visualizations/state/load", params=params,
        json={**identity, "host_id": "connected-remote"})).json() == {"state": None}
    result = (await fixture.client.post("/api/visualizations/state/records", params=params,
        json={"thread_id": display.id, "host_id": "local"})).json()
    assert result["interaction"] == {}
    assert next(iter(result["state"].values()))["state"] == {"modelContent": state["modelContent"]}
    assert "privateContent" not in json.dumps(result) and "private extra" not in json.dumps(result)
    after = fixture.repository.get_conversation(display.id)
    assert after.transcript == before.transcript and after.updated_at == before.updated_at and after.read_state == before.read_state


@pytest.mark.asyncio
async def test_display_state_cannot_revive_deleted_thread(api):
    fixture = api
    store = VisualizationStateStore(fixture.repository)
    path = str(fixture.directory / "deleted.html")
    assert store.save("local", fixture.record.id, path, {"modelContent": "original"}) == {"ok": True}
    assert fixture.repository.delete_conversation(fixture.record.id)
    response = await fixture.client.post("/api/visualizations/state/save", params={"session_id": fixture.session.session_id},
        json={"thread_id": fixture.record.id, "path": path, "state": {"modelContent": "late"}})
    assert response.status_code == 404
    assert not store._path(fixture.record.id).exists()


@pytest.mark.parametrize("endpoint", ["load", "save", "interaction", "records"])
@pytest.mark.asyncio
async def test_display_state_routes_require_the_original_connected_session(api, endpoint):
    fixture = api
    identity = {"thread_id": fixture.record.id, "host_id": "local"}
    if endpoint != "records":
        identity["path"] = str(fixture.directory / "session-owned.html")
    if endpoint == "save":
        identity["state"] = {"modelContent": {"selection": "actual"}}
    elif endpoint == "interaction":
        identity["state"] = {"selection": "actual"}
    url = "/api/visualizations/state/" + endpoint
    missing = await fixture.client.post(url, json=identity)
    assert missing.status_code == 422
    assert missing.json()["detail"][0]["loc"] == ["query", "session_id"]
    params = {"session_id": fixture.session.session_id}
    accepted = await fixture.client.post(url, params=params, json=identity)
    assert accepted.status_code == 200
    if endpoint in {"save", "interaction"}:
        assert accepted.json() == {"ok": True}
    fixture.session.is_connected = False
    fixture.sessions["replacement-session"] = SimpleNamespace(is_connected=True)
    disconnected = await fixture.client.post(url, params=params, json=identity)
    assert disconnected.status_code == 404
    assert disconnected.json()["detail"] == "The original visualization session is not connected"


@pytest.mark.parametrize("endpoint", ["load", "save", "interaction", "records"])
@pytest.mark.asyncio
async def test_display_state_routes_reject_expired_generation_before_receipt(api, monkeypatch, endpoint):
    fixture = api
    body = {"thread_id": fixture.record.id, "host_id": "local"}
    if endpoint != "records":
        body["path"] = str(fixture.directory / "generation-owned.html")
    if endpoint == "save":
        body["state"] = {"modelContent": {"selection": "actual"}}
    elif endpoint == "interaction":
        body["state"] = {"selection": "actual"}
    method = "save" if endpoint == "interaction" else endpoint
    operation = getattr(VisualizationStateStore, method)

    def expire_after_operation(store, *args, **kwargs):
        result = operation(store, *args, **kwargs)
        fixture.session.connection_generation += 1
        return result

    monkeypatch.setattr(VisualizationStateStore, method, expire_after_operation)
    response = await fixture.client.post("/api/visualizations/state/" + endpoint,
        params={"session_id": fixture.session.session_id}, json=body)
    assert response.status_code == 409
    assert response.json()["detail"] == "The original visualization session is no longer current"


@pytest.mark.asyncio
async def test_concurrent_visualization_reads_and_state_ops_share_lifecycle_while_blocking_delete(api, monkeypatch):
    fixture = api
    first = fixture.directory / "first.html"
    second = fixture.directory / "second.html"
    first.write_text("first chart", encoding="utf-8")
    second.write_text("second chart", encoding="utf-8")
    both_entered = asyncio.Event()
    release_reads = asyncio.Event()
    active_opens = 0
    original_open = fixture.backend.filesystem.open

    async def synchronized_open(*args, **options):
        nonlocal active_opens
        active_opens += 1
        if active_opens >= 2:
            both_entered.set()
        await asyncio.wait_for(release_reads.wait(), 5)
        return await original_open(*args, **options)

    monkeypatch.setattr(fixture.backend.filesystem, "open", synchronized_open)
    params = {"session_id": fixture.session.session_id}
    task_one = asyncio.create_task(
        fixture.client.post("/api/visualizations/read", params=params,
            json={"thread_id": fixture.record.id, "path": first.name})
    )
    task_two = asyncio.create_task(
        fixture.client.post("/api/visualizations/read", params=params,
            json={"thread_id": fixture.record.id, "path": second.name})
    )
    try:
        await asyncio.wait_for(both_entered.wait(), 5)
        with pytest.raises(ConversationLifecycleBusyError):
            with fixture.repository.conversation_lifecycle(fixture.record.id):
                pass
        with pytest.raises(ConversationLifecycleBusyError):
            fixture.repository.delete_conversation(fixture.record.id)
        save_one, save_two = await asyncio.gather(
            fixture.client.post("/api/visualizations/state/save", params=params,
                json={"thread_id": fixture.record.id, "host_id": "local",
                    "path": str(first), "state": {"modelContent": {"card": 1}}}),
            fixture.client.post("/api/visualizations/state/save", params=params,
                json={"thread_id": fixture.record.id, "host_id": "local",
                    "path": str(second), "state": {"modelContent": {"card": 2}}}),
        )
        assert save_one.status_code == 200 and save_one.json() == {"ok": True}
        assert save_two.status_code == 200 and save_two.json() == {"ok": True}
        load_res = await fixture.client.post("/api/visualizations/state/load", params=params,
            json={"thread_id": fixture.record.id, "host_id": "local", "path": str(first)})
        assert load_res.status_code == 200 and load_res.json()["state"]["modelContent"] == {"card": 1}
    finally:
        release_reads.set()
    res_one, res_two = await asyncio.gather(task_one, task_two)
    assert res_one.status_code == 200 and res_one.json()["contents"] == "first chart"
    assert res_two.status_code == 200 and res_two.json()["contents"] == "second chart"
    with fixture.repository.conversation_lifecycle(fixture.record.id):
        pass
