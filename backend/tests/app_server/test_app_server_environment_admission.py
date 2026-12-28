"""37103d7f request_processors.rs:645–696 and turn_processor.rs:772–827."""
from __future__ import annotations

from pathlib import Path

import pytest

from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_model_admission_request_chain import _native_thread_endpoint
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env


def _local(cwd, *roots):
    return {"environmentId": "local", "cwd": str(cwd), "runtimeWorkspaceRoots": list(map(str, roots))}


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["thread/start", "turn/start"])
async def test_invalid_selections_fail_before_persistence_or_turn_admission(tmp_path, monkeypatch, method):
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "store")
    service = AppServerService(repository=repo, default_workspace=tmp_path)
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        tid = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        before = repo.get_conversation(tid)
        mark = len(rpc.transport.all_messages)
        here = _local(tmp_path, tmp_path)
        base = {"threadId": tid, "input": [{"type": "text", "text": "Do not start"}]} if method == "turn/start" else {}
        for i, (entries, error) in enumerate([
            ([here, here], "duplicate turn environment id `local`"),
            ([{**here, "environmentId": "unknown"}], "unknown turn environment id `unknown`"),
            ([{"environmentId": "local"}], "Invalid request: missing field `cwd`"),
            ([_local("relative")], "invalid cwd for environment `local`: path `relative` does not use absolute POSIX or Windows path syntax"),
            ([_local(tmp_path, "root")], "invalid runtime workspace root for environment `local`: path `root` does not use absolute POSIX or Windows path syntax"),
            ([_local(tmp_path.as_uri())], f"invalid cwd for environment `local`: path `{tmp_path.as_uri()}` does not use absolute POSIX or Windows path syntax"),
        ], 3):
            reply = await rpc.rpc_raw(i, method, {**base, "environments": entries})
            assert reply["error"] == {"code": -32600, "message": error}
        top = await rpc.rpc_raw(12, method, {**base, "runtimeWorkspaceRoots": ["relative"]})
        assert top["error"] == {"code": -32600, "message": "invalid runtimeWorkspaceRoots: path is not absolute: relative"}
        assert (await rpc.rpc(13, "thread/loaded/list", {}))["data"] == [tid]
        assert repo.get_conversation(tid).revision == before.revision
        assert not service._active_turns
        assert not any(e.get("method") in {"turn/started", "thread/settings/updated"} for e in rpc.transport.all_messages[mark:])
    finally:
        await rpc.close()
        await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["explicit", "empty", "top", "empty_roots", "separate_cwd"])
async def test_native_environment_roots_follow_live_owner_and_cold_resume(tmp_path, monkeypatch, case):
    extra = tmp_path / "work #2 %2F"
    extra.mkdir()
    store = tmp_path / "store"
    async with _native_thread_endpoint(tmp_path, monkeypatch, "gpt-5.5", "") as (workspace, endpoint):
        original = _local(workspace, workspace)
        second = _local(extra, extra, workspace)
        selected = {
            "explicit": [second], "empty": [], "top": [_local(workspace, workspace, extra)],
            "empty_roots": [_local(extra)], "separate_cwd": [second],
        }[case]
        patch = {"environments": selected}
        if case == "top":
            patch = {"runtimeWorkspaceRoots": [str(workspace), str(extra), str(workspace)]}
        if case == "explicit":
            patch = {"environments": [_local(extra, extra, workspace, extra)], "runtimeWorkspaceRoots": [str(workspace)]}
        if case == "separate_cwd":
            patch["cwd"] = str(workspace)
        fallback = extra if case in {"explicit", "empty_roots"} else workspace
        restored = selected if case == "top" else [_local(fallback, fallback)]
        tid = None
        for cold in [False, True]:
            service = AppServerService(repository=ConversationRepository(store), default_workspace=workspace)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                opened = await rpc.rpc(2, "thread/resume" if cold else "thread/start",
                    {"threadId": tid} if cold else {"cwd": str(workspace)})
                tid = opened["thread"]["id"]
                assert opened["thread"]["environments"] == (restored if cold else [original])
                assert opened["runtimeWorkspaceRoots"] == (restored[0] if cold else original)["runtimeWorkspaceRoots"]
                expected = restored if cold else selected
                for n in (3, 4):
                    mark = len(rpc.transport.all_messages)
                    count = len(endpoint.requests)
                    await rpc.rpc(n, "turn/start", {"threadId": tid,
                        "input": [{"type": "text", "text": f"Step {n}"}], **(patch if n == 3 and not cold else {})})
                    terminal = await rpc.wait_for_notification("turn/completed", after_index=mark, timeout=20)
                    assert terminal["params"]["turn"]["status"] == "completed", terminal
                    assert len(endpoint.requests) == count + 1
                    events = [e["params"]["threadSettings"] for e in rpc.transport.all_messages[mark:]
                        if e.get("method") == "thread/settings/updated"]
                    assert [(s["cwd"], s["environments"]) for s in events] == (
                        [(str(fallback), expected)] if n == 3 and not cold else [])
                    thread = (await rpc.rpc(n + 10, "thread/read", {"threadId": tid}))["thread"]
                    assert thread["cwd"] == str(fallback) and thread["environments"] == expected
                    runtime = service.thread_runtime(service._store_id(), tid)
                    assert [(s.cwd, s.workspace_roots) for s in runtime.thread_environments.selections()] == [
                        (Path(e["cwd"]).as_uri(), tuple(Path(p).as_uri() for p in e["runtimeWorkspaceRoots"])) for e in expected]
                live = await rpc.rpc(16, "thread/resume", {"threadId": tid})
                assert live["thread"]["environments"] == expected
                assert live["runtimeWorkspaceRoots"] == (expected[0]["runtimeWorkspaceRoots"] if expected else [])
            finally:
                await rpc.close()
                await service.shutdown()
