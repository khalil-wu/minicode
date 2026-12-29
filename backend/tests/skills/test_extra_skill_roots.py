from __future__ import annotations

import asyncio

import pytest

from backend.agent.message import AgentEvent, UserCommand
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager
from backend.skills.runtime_roots import RuntimeSkillRoots
from backend.tests.conversations.test_conversation_window_follower import windows
from backend.tests.ws.test_unconfigured_session_protocol import ProtocolSocket, protocol_environment


@pytest.mark.asyncio
async def test_extra_roots_are_global_user_scope_replaceable_watched_and_frozen_for_active_turns(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda self: [("user", root) for root in self._extra_roots])
    notifications = asyncio.Queue()

    async def changed():
        await notifications.put(True)

    roots = RuntimeSkillRoots(changed, throttle_seconds=.05)
    first = SkillManager(SkillLoader(), runtime_roots=roots)
    second = SkillManager(SkillLoader(), runtime_roots=roots)
    root = tmp_path / "extra"
    file = root / "workflow" / "SKILL.md"
    file.parent.mkdir(parents=True)
    file.write_text("---\nname: extra-workflow\ndescription: original description\n---\nOriginal instructions", encoding="utf-8")
    try:
        await roots.set_extra_roots([str(root)])
        await asyncio.wait_for(notifications.get(), 3)
        assert first.list_all()[0]["source_level"] == "user"
        frozen = first.snapshot(None)
        assert second.get_meta("extra-workflow").description == "original description"
        file.write_text("---\nname: extra-workflow\ndescription: actual live edit\n---\nUpdated instructions", encoding="utf-8")
        await asyncio.wait_for(notifications.get(), 5)
        assert second.get_meta("extra-workflow").description == "actual live edit"
        assert frozen.get_meta("extra-workflow").description == "original description"
        missing = tmp_path / "missing"
        await roots.set_extra_roots([str(missing)])
        await asyncio.wait_for(notifications.get(), 3)
        assert first.list_all() == second.list_all() == []
        late = missing / "late" / "SKILL.md"
        late.parent.mkdir(parents=True)
        late.write_text("---\nname: late-created-skill\ndescription: Watched missing root\n---\nLate instructions", encoding="utf-8")
        await asyncio.wait_for(notifications.get(), 5)
        assert second.get_meta("late-created-skill") is not None
        await roots.set_extra_roots([])
        assert roots.roots == ()
        assert first.list_all() == []
        with pytest.raises(ValueError, match="absolute"):
            await roots.set_extra_roots(["relative/path"])
    finally:
        await roots.aclose()
    assert not roots._observer.is_alive()


@pytest.mark.asyncio
async def test_extra_roots_command_updates_both_real_session_catalogs_and_broadcasts_global_change(windows, tmp_path, monkeypatch):
    manager, owner, follower, _, _, _, drain = windows
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda self: [("user", root) for root in self._extra_roots])

    async def changed():
        await manager.broadcast_event(AgentEvent("skills/changed", {}))

    roots = RuntimeSkillRoots(changed, throttle_seconds=.05)
    for session in (owner, follower):
        session.skill_manager = SkillManager(SkillLoader(), runtime_roots=roots)
    path = tmp_path / "runtime-skills" / "new" / "SKILL.md"
    path.parent.mkdir(parents=True)
    path.write_text("---\nname: runtime-command-skill\ndescription: Actual user runtime root\n---\nInstructions", encoding="utf-8")
    try:
        await follower.command_dispatcher._dispatch_client_command(UserCommand("skills/extraRoots/set", {
            "client_command_id": "extra-roots", "extraRoots": [str(path.parent.parent)]}), follower.connection_generation)
        await drain()
        assert owner.skill_manager.get_meta("runtime-command-skill") is not None
        assert follower.skill_manager.get_meta("runtime-command-skill") is not None
        assert all(any(event["type"] == "skills/changed" for event in session.ws.sent) for session in (owner, follower))
        assert any(event.get("client_command_id") == "extra-roots" and event.get("level") == "success" for event in follower.ws.sent)
    finally:
        await roots.aclose()


@pytest.mark.asyncio
async def test_application_websocket_entrypoint_carries_bootstrap_roots_to_new_and_reconnected_sessions(tmp_path, monkeypatch, protocol_environment):
    from backend import main
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda self: [("user", root) for root in self._extra_roots])
    skill = tmp_path / "app-shared-skills" / "workflow" / "SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("---\nname: actual-app-shared-root\ndescription: Original bootstrap owner\n---\nShared instructions", encoding="utf-8")
    sockets = [ProtocolSocket("app-shared-roots-first"), ProtocolSocket("app-shared-roots-second")]
    async with main.lifespan(main.app):
        tasks = [asyncio.create_task(main.websocket_endpoint(socket)) for socket in sockets]
        active = list(zip(sockets, tasks))
        try:
            for socket in sockets:
                await socket.until("llm.model.updated")
            manager = main._state.ws_manager
            first, second = [manager.get_session(socket.query_params["session_id"]) for socket in sockets]
            roots = main._state.bootstrap.runtime_skill_roots
            await sockets[0].command("skills/extraRoots/set", client_command_id="app-extra-roots", extraRoots=[str(skill.parent.parent)])
            result = await sockets[0].until("command.result", client_command_id="app-extra-roots")
            assert result["level"] == "success" and roots.roots == (skill.parent.parent.resolve(),)
            for session in (first, second):
                assert session.skill_manager.get_meta("actual-app-shared-root").source_level == "user"
            await sockets[0].finish(tasks[0])
            reconnect = ProtocolSocket(sockets[0].query_params["session_id"])
            reconnect_task = asyncio.create_task(main.websocket_endpoint(reconnect))
            active = [(sockets[1], tasks[1]), (reconnect, reconnect_task)]
            await reconnect.until("llm.model.updated")
            assert manager.get_session(reconnect.query_params["session_id"]) is first
            assert first.skill_manager.get_meta("actual-app-shared-root") is not None
            await reconnect.command("skills/extraRoots/set", client_command_id="replace-app-extra-roots", extraRoots=[])
            result = await reconnect.until("command.result", client_command_id="replace-app-extra-roots")
            assert result["level"] == "success" and roots.roots == ()
            assert first.skill_manager.list_all() == second.skill_manager.list_all() == []
        finally:
            for socket, task in active:
                await socket.finish(task)
