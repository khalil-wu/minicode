"""Codex 37103d7f agents_md_manager.rs and app-server/tests/suite/v2/thread_resume.rs."""
from __future__ import annotations

import json

import pytest

from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.tests.support.guardian_http_fixture import classifier_events, http_endpoint, send_sse
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env


@pytest.mark.asyncio
@pytest.mark.parametrize("trust,budget,scenario,include_project", [
    ("trusted", 32768, "ordinary", True), ("untrusted", 32768, "ordinary", False),
    ("trusted", 0, "ordinary", False), ("trusted", 32768, "before_first", True),
    ("trusted", 32768, "no_environments", False), ("trusted", 32768, "change_cwd", True),
])
async def test_instruction_sources_follow_applied_prompt_across_rejoin_and_restart(
    tmp_path, monkeypatch, trust, budget, scenario, include_project,
):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(settings.parent))
    original = settings.parent / "AGENTS.md"
    override = settings.parent / "AGENTS.override.md"
    original.write_text("GLOBAL_PROVIDER_A")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    project = workspace / "AGENTS.md"
    project.write_text("REPOSITORY_INSTRUCTION")
    saved_sources = [str(project)] if include_project else []
    store = tmp_path / "store"
    active_workspace = workspace
    start_options = {"environments": []} if scenario == "no_environments" else {}
    if scenario == "change_cwd":
        active_workspace = tmp_path / "alternate"
        active_workspace.mkdir()
        (active_workspace / "AGENTS.md").write_text("REPOSITORY_INSTRUCTION")
        project.write_text("STALE_SOURCE_SHOULD_NOT_BE_SENT")

    async def respond(request, reader, writer):
        await send_sse(writer, classifier_events(request.index, choice="ack", encrypted=False))

    async def turn(rpc, number):
        mark = len(rpc.transport.all_messages)
        options = {"cwd": str(active_workspace)} if scenario == "change_cwd" and not endpoint.requests else {}
        started = await rpc.rpc(number, "turn/start", {**options,
            "threadId": tid, "input": [{"type": "text", "text": f"step {number}"}],
        })
        completed = await rpc.wait_for_notification("turn/completed", after_index=mark,
            predicate=lambda event: event["params"]["turn"]["id"] == started["turn"]["id"], timeout=20)
        assert completed["params"]["turn"]["status"] == "completed"

    async with http_endpoint(respond) as endpoint:
        settings.write_text(json.dumps({
            "projects": {str(path): {"trust_level": trust} for path in (workspace, active_workspace)},
            "project_doc_max_bytes": budget,
            "features": {"hooks": False, "memories": False},
            "model": "gpt-5.4", "model_provider": "test_local",
            "model_providers": {"test_local": {"name": "Local model", "base_url": endpoint.url + "/v1",
                "wire_api": "responses", "requires_openai_auth": False, "supports_websockets": False}},
        }))
        service = AppServerService(repository=ConversationRepository(store), default_workspace=workspace)
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            first = await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "approvalPolicy": "never",
                "sandbox": "danger-full-access", **start_options})
            tid = first["thread"]["id"]
            assert first["instructionSources"] == [str(original), *saved_sources]
            if scenario == "before_first":
                project.unlink()
            await turn(rpc, 3)
            project = active_workspace / "AGENTS.md"
            saved_sources = [str(project)] if include_project else []
            if scenario != "before_first":
                project.unlink()
            override.write_text("GLOBAL_PROVIDER_B")
            rejoined = await rpc.rpc(4, "thread/resume", {"threadId": tid})
            assert rejoined["cwd"] == str(active_workspace)
            assert rejoined["instructionSources"] == [str(original), *saved_sources]
            await turn(rpc, 5)
            refreshed = await rpc.rpc(6, "thread/resume", {"threadId": tid})
            assert refreshed["instructionSources"] == [str(override), *saved_sources]
            fork = await rpc.rpc(7, "thread/fork", {"threadId": tid})
            assert fork["instructionSources"] == [str(override)]
        finally:
            await rpc.close()
            await service.shutdown()

        service = AppServerService(repository=ConversationRepository(store), default_workspace=workspace)
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            cold = await rpc.rpc(2, "thread/resume", {"threadId": tid})
            assert cold["cwd"] == str(active_workspace)
            assert cold["instructionSources"] == [str(override)]
            await turn(rpc, 3)
        finally:
            await rpc.close()
            await service.shutdown()
        assert not any("STALE_SOURCE_SHOULD_NOT_BE_SENT" in json.dumps(req.body) for req in endpoint.requests)
        markers = ("GLOBAL_PROVIDER_A", "GLOBAL_PROVIDER_B", "REPOSITORY_INSTRUCTION")
        counts = [[json.dumps(req.body).count(token) for token in markers] for req in endpoint.requests]
        assert counts == ([[1, 0, 1], [1, 1, 2], [1, 2, 2]] if include_project else
                          [[1, 0, 0], [1, 1, 0], [1, 1, 0]])


@pytest.mark.asyncio
async def test_changed_authority_invalidates_instruction_cache_even_when_reload_fails(tmp_path, monkeypatch):
    from backend.agent import environment_prompt
    from backend.tests.workspace.test_project_instruction_trust_admission import _snapshot

    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "home"))
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    project = workspace / "AGENTS.md"
    project.write_text("old repository")
    cache = environment_prompt.ThreadInstructionCache()
    settings = environment_prompt.project_instruction_settings({})
    snapshot = _snapshot(workspace)
    _, loaded = await cache.refresh(snapshot, settings)
    assert loaded.text == "old repository"
    assert cache.sources == (str(project),)
    _, excluded = await cache.refresh(snapshot, settings._replace(trusted=False))
    assert not excluded.text and not cache.sources
    project.write_text("new repository")
    _, restored = await cache.refresh(snapshot, settings)
    assert restored.text == "new repository"
    assert cache.sources == (str(project),)

    async def denied(*args, **kwargs):
        raise PermissionError("read denied")

    with monkeypatch.context() as isolated:
        isolated.setattr(environment_prompt, "load_environment_project_instructions", denied)
        with pytest.raises(PermissionError, match="read denied"):
            await cache.refresh(snapshot, settings._replace(max_bytes=3))
        assert not cache.sources
    project.unlink()
    _, missing = await cache.refresh(snapshot, settings)
    assert not missing.text and not cache.sources
