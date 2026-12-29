from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.commands.registry import CommandRegistry
from backend.permissions.context import PermissionContext
from backend.workspace.state import (
    clear_active_workspace_root,
    get_explicit_active_workspace_root,
    set_active_workspace_root,
)
from backend.ws.session_lifecycle import SessionLifecycle


class _Context:
    def __init__(self, root: Path, *, fail: bool = False) -> None:
        self.root_path = str(root)
        self._fail = fail

    async def initialize(self):
        if self._fail:
            raise RuntimeError("index failed")
        return object()


class _MCPManager:
    def __init__(self, workspace_root: Path) -> None:
        self.workspace_root = workspace_root.resolve()

    def get_all_status(self) -> list[dict]:
        return []


class _Bootstrap:
    def __init__(self, old_root: Path, new_root: Path) -> None:
        self.old_manager = _MCPManager(old_root)
        self.new_manager = _MCPManager(new_root)
        self.managers = {
            self.old_manager.workspace_root: self.old_manager,
            self.new_manager.workspace_root: self.new_manager,
        }
        self.begun: list[Path] = []
        self.activated: list[Path] = []

    async def begin_mcp_workspace_activation(self, workspace_root: Path):
        self.begun.append(workspace_root)
        manager = self.managers[workspace_root]

        async def ready():
            return manager

        return manager, asyncio.create_task(ready())

    async def activate_mcp_workspace(self, workspace_root: Path):
        self.activated.append(workspace_root)
        return self.managers[workspace_root]


class _Session:
    def __init__(self, old_context: _Context) -> None:
        self.active_conversation_id = ""
        self.event_outbox = SimpleNamespace(client_command_id="")
        self.command_registry = CommandRegistry()
        self.skill_manager = None
        self.permission_context = PermissionContext(mode="bypass")
        self.mcp_manager = None
        self.registry_refreshes: list[tuple[Path | None, _MCPManager | None, bool]] = []
        self.restarted: list[Path] = []
        self.events = []
        self.payloads: list[dict] = []
        self.session_id = "session-workspace-rollback"
        self.is_connected = True
        self.session_lifecycle = SessionLifecycle(self)
        self.session_lifecycle.workspace_context = old_context
        self.session_lifecycle.workspace_root = Path(old_context.root_path).resolve()
        self.session_lifecycle.restart_file_watcher = self._record_file_watcher_restart

    async def _run_cwd_changed_hook(self, *, old_cwd: str, new_cwd: str) -> None:
        return None

    def _record_file_watcher_restart(self, workspace_root: Path) -> None:
        self.restarted.append(Path(workspace_root).resolve())

    async def send_event(self, event) -> None:
        self.events.append(event)

    async def send_payload(
        self,
        payload: dict,
        *,
        log_context: str = "",
        **_kwargs,
    ) -> bool:
        self.payloads.append(dict(payload))
        return True

    def runtime_capabilities_payload(self, *, source: str = "session", skill_catalog=None, config_snapshot=None, composer_catalog=None) -> dict:
        return {
            "type": "runtime.capabilities",
            "session_id": self.session_id,
            "source": source,
            "capabilities": {},
        }

    async def send_runtime_capabilities(self, *, source: str) -> None:
        return None

    def refresh_tool_registry_if_mcp_changed(
        self, *, workspace_root: Path | None, allow_when_busy: bool = True
    ) -> bool:
        self.registry_refreshes.append((workspace_root, self.mcp_manager, allow_when_busy))
        return False


def test_workspace_activation_failure_rolls_back_context_root_and_watcher(monkeypatch, tmp_path: Path) -> None:
    old_root = tmp_path / "old"
    new_root = tmp_path / "new"
    old_root.mkdir()
    new_root.mkdir()
    old_context = _Context(old_root)
    new_context = _Context(new_root, fail=True)
    session = _Session(old_context)
    bootstrap = _Bootstrap(old_root, new_root)
    session.mcp_manager = bootstrap.old_manager
    from backend.api import _state

    monkeypatch.setattr(_state, "bootstrap", bootstrap)
    set_active_workspace_root(old_root)
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _path: True)
    monkeypatch.setattr(
        "backend.services.workspace_service.create_workspace_context",
        lambda project_path: new_context,
    )

    try:
        result = asyncio.run(
            session.session_lifecycle.activate_workspace_path(
                str(new_root),
                wait_for_initialize=True,
                error_command=None,
            )
        )
        active_root = get_explicit_active_workspace_root()
    finally:
        clear_active_workspace_root()

    assert result is False
    assert session.session_lifecycle.workspace_context is old_context
    assert session.session_lifecycle.workspace_root == old_root.resolve()
    assert session.mcp_manager is bootstrap.old_manager
    assert active_root == old_root.resolve()
    assert session.restarted == []
    assert bootstrap.activated == []
    assert bootstrap.begun == []
    assert session.registry_refreshes == []
    assert session.events and "index failed" in session.events[-1].data["message"]


@pytest.mark.parametrize("wait_for_initialize", [False, True], ids=["conversation-switch", "explicit-activation"])
@pytest.mark.parametrize("workspace_state", ["untrusted", "missing"])
def test_failed_workspace_admission_preserves_previous_runtime_until_owner_changes(
    monkeypatch, tmp_path: Path, wait_for_initialize: bool, workspace_state: str,
) -> None:
    previous_root = tmp_path / "previous"
    previous_root.mkdir()
    target_root = tmp_path / "target"
    if workspace_state == "untrusted":
        target_root.mkdir()
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", tmp_path / "absent-ledger.json")
    previous_context = _Context(previous_root)
    session = _Session(previous_context)
    session.active_conversation_id = "conv-source"
    previous_mcp = _MCPManager(previous_root)
    session.mcp_manager = previous_mcp
    stopped = []
    watcher = SimpleNamespace(stop=lambda: stopped.append(True))
    lifecycle = session.session_lifecycle
    lifecycle.workspace_root = previous_root
    lifecycle.file_watcher = watcher

    requested_command = "workspace.activate" if wait_for_initialize else "conversation.switch"
    result = asyncio.run(lifecycle.activate_workspace_path(
        str(target_root), wait_for_initialize=wait_for_initialize,
        conversation_id="conv-target", error_command=requested_command,
    ))

    assert result is False
    assert lifecycle.workspace_context is previous_context
    assert lifecycle.workspace_root == previous_root
    assert session.mcp_manager is previous_mcp
    assert session.registry_refreshes == []
    assert lifecycle.file_watcher is watcher
    assert not stopped
    assert session.active_conversation_id == "conv-source"
    event = session.events[-1]
    assert event.type == "command.result"
    assert event.data["command"] == requested_command
    assert event.data["level"] == "error"
    assert event.data["data"]["error_code"] == f"workspace_{workspace_state}"
    assert event.data["data"]["conversation_id"] == "conv-target"
    assert event.data["data"]["workspace_root"] == str(target_root)


def test_background_workspace_index_failure_keeps_the_committed_new_owner(
    monkeypatch,
    tmp_path: Path,
) -> None:
    old_root = tmp_path / "old"
    new_root = tmp_path / "new"
    old_root.mkdir()
    new_root.mkdir()
    old_context = _Context(old_root)
    new_context = _Context(new_root, fail=True)
    session = _Session(old_context)
    set_active_workspace_root(old_root)
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _path: True)
    monkeypatch.setattr(
        "backend.services.workspace_service.create_workspace_context",
        lambda project_path: new_context,
    )

    from backend.api import _state

    bootstrap = _Bootstrap(old_root, new_root)
    session.mcp_manager = bootstrap.old_manager
    monkeypatch.setattr(_state, "bootstrap", bootstrap)

    async def scenario() -> tuple[bool, Path | None]:
        result = await session.session_lifecycle.activate_workspace_path(
            str(new_root),
            wait_for_initialize=False,
            error_command=None,
        )
        context_task = session.session_lifecycle.workspace_context_task
        assert context_task is not None
        await context_task
        mcp_task = session.session_lifecycle.workspace_mcp_task
        if mcp_task is not None:
            await mcp_task
        return result, get_explicit_active_workspace_root()

    try:
        result, active_root = asyncio.run(scenario())
    finally:
        clear_active_workspace_root()

    assert result is True
    assert session.session_lifecycle.workspace_context is new_context
    assert session.session_lifecycle.workspace_root == new_root.resolve()
    assert session.mcp_manager is bootstrap.new_manager
    # Workspace ownership is session-scoped. Global active-workspace state is
    # intentionally unchanged by activation, including the background index
    # path, so another session cannot observe this session's directory.
    assert active_root == old_root.resolve()
    assert session.restarted == [new_root.resolve()]
    assert bootstrap.begun == [new_root.resolve()]
    assert bootstrap.activated == []
    assert session.registry_refreshes == [
        (new_root.resolve(), None, False),
        (new_root.resolve(), bootstrap.new_manager, False),
        (new_root.resolve(), bootstrap.new_manager, False),
    ]
    assert session.events and "index failed" in session.events[-1].data["message"]


@pytest.mark.parametrize("outcome", ["current", "superseded", "roots-changed", "cold"])
def test_workspace_skill_discovery_does_not_block_the_event_loop_or_publish_a_stale_owner(
    monkeypatch, tmp_path: Path, outcome: str,
) -> None:
    from backend.api import _state
    from backend.skills.loader import SkillLoader
    from backend.skills.manager import SkillManager

    old_root, new_root = tmp_path / "old-skills", tmp_path / "new-skills"
    old_root.mkdir()
    new_root.mkdir()
    old_extra, new_extra = tmp_path / "old-extra", tmp_path / "new-extra"
    for root, name in ((old_extra, "old-extra-skill"), (new_extra, "new-extra-skill")):
        directory = root / name
        directory.mkdir(parents=True)
        (directory / "SKILL.md").write_text(f"---\nname: {name}\ndescription: test {name}\n---\nInstructions", encoding="utf-8")
    roots = SimpleNamespace(roots=(old_extra,), revision=1)
    session = _Session(_Context(old_root))
    manager = SkillManager(SkillLoader(old_root), runtime_roots=roots)
    if outcome != "cold":
        manager.discover()
    session.skill_manager = manager
    bootstrap = _Bootstrap(old_root, new_root)
    session.mcp_manager = bootstrap.old_manager
    monkeypatch.setattr(_state, "bootstrap", bootstrap)
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _path: True)
    monkeypatch.setattr("backend.services.workspace_service.create_workspace_context", lambda root: _Context(root))
    entered, release = threading.Event(), threading.Event()
    snapshot = SkillManager.snapshot
    worker_threads: list[int] = []
    scans = []
    discover = SkillLoader.discover

    def record_scan(loader, **kwargs):
        scans.append((threading.get_ident(), loader._project_root))
        return discover(loader, **kwargs)

    monkeypatch.setattr(SkillLoader, "discover", record_scan)

    def held_snapshot(target, *args, **kwargs):
        worker_threads.append(threading.get_ident())
        if not entered.is_set():
            entered.set()
            assert release.wait(5), "skill discovery was not released"
        return snapshot(target, *args, **kwargs)

    monkeypatch.setattr(SkillManager, "snapshot", held_snapshot)

    async def scenario():
        loop_thread = threading.get_ident()
        assert await session.session_lifecycle.activate_workspace_path(str(new_root), wait_for_initialize=False)
        task = session.session_lifecycle.workspace_context_task
        try:
            assert await asyncio.wait_for(asyncio.to_thread(entered.wait, 3), 4)
            assert worker_threads == [worker_threads[0]] and worker_threads[0] != loop_thread
            if outcome == "superseded":
                session.session_lifecycle.workspace_generation += 1
            elif outcome == "roots-changed":
                roots.roots = (new_extra,)
                roots.revision += 1
        finally:
            release.set()
            await task
        assert manager._loader._project_root == (old_root if outcome == "superseded" else new_root).resolve()
        assert scans == [(worker, new_root) for worker in worker_threads]
        if outcome == "roots-changed":
            assert len(worker_threads) == 2
            names = {meta.name for meta in manager.list_metas()}
            assert "new-extra-skill" in names and "old-extra-skill" not in names
        mcp_task = session.session_lifecycle.workspace_mcp_task
        if mcp_task is not None:
            await mcp_task

    asyncio.run(scenario())


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["none", "permission", "workspace", "retry", "config", "manager"])
async def test_switch_capabilities_share_only_the_current_workspace_skill_discovery(
    monkeypatch, tmp_path: Path, change: str,
) -> None:
    from backend.api import _state
    from backend.config import load_config
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
    from backend.skills.loader import SkillLoader
    from backend.skills.manager import SkillManager

    def write(root, name):
        path = root / "skills" / name / "SKILL.md"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"---\nname: {name}\ndescription: Owned by {name}\n---\nInstructions", encoding="utf-8")
        return path

    a, b = tmp_path / "a", tmp_path / "b"
    write(a, "only-a")
    original = write(b, "only-b")
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda self: [("workspace", self._project_root / "skills")])
    monkeypatch.setattr(_state, "bootstrap", _Bootstrap(a, b))
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda path: path in (a, b))
    monkeypatch.setattr("backend.services.workspace_service.create_workspace_context", _Context)
    monkeypatch.setattr("backend.ws.session_lifecycle.sandbox_capability_for_context", lambda *_: {})
    monkeypatch.setattr("backend.commands.catalog.get_enabled_composer_command_catalog", lambda *_, **kw: [])
    session = _Session(_Context(a))
    restricted = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(tmp_path / "settings.json")),
        {"skills": {"config": [{"name": "only-b", "enabled": False}]}}),))
    # An earlier capture may have bound the previous workspace's config.
    session.skill_manager = SkillManager(SkillLoader(a)).snapshot(a, config_stack=restricted)
    session.config = load_config(cwd=a, resolve_credentials=False)
    session.is_connected = False
    replacement = SkillManager(SkillLoader(a)).clone_host_catalog()
    lifecycle = session.session_lifecycle
    lifecycle.workspace_root_for_conversation = lambda *_: lifecycle.workspace_root
    session.runtime_capabilities_payload = lambda **kw: {
        "type": "runtime.capabilities",
        "root": lifecycle.workspace_root,
        "names": [skill["name"] for skill in kw["skill_catalog"]],
    }
    started, release = threading.Event(), threading.Event()
    scans = []
    discover = SkillLoader.discover

    def held_scan(loader, **kwargs):
        scans.append(loader._project_root)
        if not started.is_set():
            started.set()
            assert release.wait(5)
            if change == "retry":
                raise OSError("fixture discovery failed")
        return discover(loader, **kwargs)

    monkeypatch.setattr(SkillLoader, "discover", held_scan)

    async def activate(root):
        assert await lifecycle.activate_workspace_path(str(root), wait_for_initialize=False)
        return lifecycle.workspace_context_task

    async def publish():
        await lifecycle.send_runtime_capabilities(source="workspace.activate.conversation.switch")

    def payloads():
        return [(p["root"], p["names"]) for p in session.payloads if p["type"] == "runtime.capabilities"]

    projection = await activate(b)
    readers = []
    try:
        if change != "none":
            assert await asyncio.to_thread(started.wait, 3)
        # The first reader can arrive before the background task starts.
        readers = [asyncio.create_task(publish()) for _ in range(9 if change == "none" else 2)]
        assert await asyncio.to_thread(started.wait, 3)
        cancelled = readers.pop()
        cancelled.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(cancelled, 2)
        if change == "permission":
            session.permission_context = PermissionContext(mode="confirm")
        elif change == "manager":
            session.skill_manager = replacement
        elif change == "workspace":
            projection = await activate(a)
        elif change == "config":
            monkeypatch.setattr("backend.config.load_config", lambda **kw: SimpleNamespace(config_layer_stack=restricted))
    finally:
        release.set()
        await asyncio.wait_for(asyncio.gather(projection, *readers), 5)
    if change == "none":
        assert scans == [b]
        assert payloads() == [(b, ["only-b"])] * 8
        original.unlink()
        write(b, "replacement")
        for root in (a, b):
            task = await activate(root)
            assert await task
            await publish()
        assert scans == [b, a, b]
        assert payloads()[-2:] == [(a, ["only-a"]), (b, ["replacement"])]
        # A live workspace must not pin one activation's policy for later scans.
        write(b, "only-b")
        monkeypatch.setattr("backend.config.load_config_layer_stack", lambda **kw: restricted)
        session.skill_manager.discover()
        assert session.skill_manager.get_meta("only-b") is None
    elif change == "retry":
        assert scans == [b, b]
        assert payloads() == [(b, ["only-b"])]
    elif change == "config":
        assert payloads() == [(b, [])]
    else:
        assert not payloads()
        if change == "manager":
            assert session.restarted == [b]
        await publish()
        assert payloads() == ([(a, ["only-a"])] if change == "workspace" else [(b, ["only-b"])])
    for task in (lifecycle.workspace_mcp_task, lifecycle.sandbox_capability_task, *lifecycle._retired_workspace_tasks):
        if task is not None:
            await asyncio.gather(task, return_exceptions=True)
