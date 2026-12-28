"""Source throttle timing and private filesystem Skill invalidation."""
from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.skills import runtime_roots
from backend.skills.loader import SkillLoader, watchable_project_skill_roots
from backend.skills.manager import SkillManager
from backend.skills.runtime_roots import RuntimeSkillRoots


def _controlled_cooldown(monkeypatch):
    waits = asyncio.Queue()
    release = asyncio.Event()
    finished = asyncio.Event()
    loop = asyncio.get_running_loop()
    clock = [loop.time()]

    async def sleep(delay):
        waits.put_nowait(delay)
        try:
            await release.wait()
            clock[0] += delay
        finally:
            finished.set()

    monkeypatch.setattr(runtime_roots, "asyncio", SimpleNamespace(
        get_running_loop=lambda: SimpleNamespace(time=lambda: clock[0], call_soon_threadsafe=loop.call_soon_threadsafe), create_task=asyncio.create_task,
        sleep=sleep, to_thread=asyncio.to_thread, CancelledError=asyncio.CancelledError,
    ))
    return waits, release, finished


@pytest.mark.asyncio
async def test_first_event_is_immediate_and_changes_during_callback_and_cooldown_coalesce(monkeypatch):
    waits, release_cooldown, _ = _controlled_cooldown(monkeypatch)
    notices = asyncio.Queue()
    release_callback = asyncio.Event()
    delivered = []

    async def changed():
        delivered.append(roots.revision)
        notices.put_nowait(roots.revision)
        if len(delivered) == 1:
            await release_callback.wait()

    roots = RuntimeSkillRoots(changed)
    try:
        roots._changed()
        assert await asyncio.wait_for(notices.get(), 1) == 1
        assert waits.empty(), "The first event must not enter the ten-second cooldown"
        for _ in range(20):
            roots._changed()
        release_callback.set()
        delay = await asyncio.wait_for(waits.get(), 1)
        assert 0 < delay <= 10
        for _ in range(20):
            roots._changed()
        release_cooldown.set()
        assert await asyncio.wait_for(notices.get(), 1) == 2
        await roots._pending
        assert delivered == [1, 2]
        assert waits.empty()
    finally:
        await roots.aclose()


@pytest.mark.asyncio
async def test_callback_time_counts_toward_the_interval(monkeypatch):
    waits, _, _ = _controlled_cooldown(monkeypatch)
    notices = asyncio.Queue()
    release_callback = asyncio.Event()
    clock = [100.0]
    delivered = []

    async def changed():
        delivered.append(clock[0])
        notices.put_nowait(roots.revision)
        if len(delivered) == 1:
            await release_callback.wait()

    roots = RuntimeSkillRoots(changed)
    roots._loop = SimpleNamespace(time=lambda: clock[0])
    try:
        roots._changed()
        assert await asyncio.wait_for(notices.get(), 1) == 1
        clock[0] = 111.0
        roots._changed()
        release_callback.set()
        assert await asyncio.wait_for(notices.get(), 1) == 2
        await roots._pending
        assert delivered == [100.0, 111.0]
        assert waits.empty(), "A slow callback must not start another full interval"
    finally:
        await roots.aclose()


@pytest.mark.asyncio
async def test_close_cancels_pending_delivery_before_waiting_for_observer_join(monkeypatch):
    waits, _, cancelled = _controlled_cooldown(monkeypatch)
    notices = asyncio.Queue()

    async def changed():
        notices.put_nowait(roots.revision)

    roots = RuntimeSkillRoots(changed)
    roots._changed()
    assert await asyncio.wait_for(notices.get(), 1) == 1
    roots._changed()
    await asyncio.wait_for(waits.get(), 1)
    pending = roots._pending
    join_started = asyncio.Event()
    release_join = threading.Event()
    loop = asyncio.get_running_loop()

    class JoiningObserver:
        stopped = False

        def stop(self):
            self.stopped = True

        def join(self):
            loop.call_soon_threadsafe(join_started.set)
            release_join.wait()

    observer = JoiningObserver()
    roots._observer = observer
    closing = asyncio.create_task(roots.aclose())
    try:
        await asyncio.wait_for(join_started.wait(), 1)
        await asyncio.wait_for(cancelled.wait(), 1)
        assert pending.cancelled()
        assert observer.stopped
        roots._changed()
        assert roots.revision == 1 and notices.empty()
    finally:
        release_join.set()
        await closing


@pytest.mark.asyncio
async def test_replacing_roots_retires_old_pending_work_without_losing_the_new_batch(tmp_path, monkeypatch):
    waits, release, _ = _controlled_cooldown(monkeypatch)
    first, second = tmp_path / "first", tmp_path / "second"
    first.mkdir()
    second.mkdir()
    notices = asyncio.Queue()

    async def changed():
        notices.put_nowait((roots.revision, roots.roots))

    roots = RuntimeSkillRoots(changed)
    try:
        await roots.set_extra_roots([str(first)])
        assert await notices.get() == (1, (first,))
        roots._changed()
        assert await asyncio.wait_for(notices.get(), 1) == (2, (first,))
        deadline = roots._next_allowed
        roots._changed()
        await asyncio.wait_for(waits.get(), 1)
        old_pending = roots._pending
        await roots.set_extra_roots([str(second)])
        assert await notices.get() == (3, (second,))
        assert roots._next_allowed == deadline
        roots._changed()
        assert 0 < await asyncio.wait_for(waits.get(), 1) <= 10
        assert roots._pending is not old_pending and old_pending.cancelled()
        release.set()
        assert await asyncio.wait_for(notices.get(), 1) == (4, (second,))
        await roots._pending
        assert notices.empty()
    finally:
        await roots.aclose()
    assert not roots._observer.is_alive()


@pytest.mark.asyncio
async def test_replacing_roots_cancels_an_active_callback_before_it_can_publish_for_the_new_roots(tmp_path, monkeypatch):
    waits, release_cooldown, _ = _controlled_cooldown(monkeypatch)
    first, second = tmp_path / "first", tmp_path / "second"
    first.mkdir()
    second.mkdir()
    callback_started = asyncio.Event()
    callback_cancelled = asyncio.Event()
    release_old_callback = asyncio.Event()
    notices = asyncio.Queue()

    async def changed():
        if roots.roots == (first,) and roots.revision == 2:
            callback_started.set()
            try:
                await release_old_callback.wait()
            finally:
                callback_cancelled.set()
        notices.put_nowait((roots.revision, roots.roots))

    roots = RuntimeSkillRoots(changed)
    try:
        await roots.set_extra_roots([str(first)])
        assert await notices.get() == (1, (first,))
        roots._changed()
        await asyncio.wait_for(callback_started.wait(), 1)
        old_pending = roots._pending
        deadline = roots._next_allowed
        await roots.set_extra_roots([str(second)])
        assert await notices.get() == (3, (second,))
        await asyncio.wait_for(callback_cancelled.wait(), 1)
        assert old_pending.cancelled() and roots._next_allowed == deadline
        release_old_callback.set()
        roots._changed()
        await asyncio.wait_for(waits.get(), 1)
        release_cooldown.set()
        assert await asyncio.wait_for(notices.get(), 1) == (4, (second,))
        await roots._pending
        assert notices.empty()
    finally:
        await roots.aclose()


@pytest.mark.asyncio
async def test_real_interval_limits_a_burst_and_an_idle_event_does_not_restart_the_wait():
    notices = asyncio.Queue()
    loop = asyncio.get_running_loop()

    async def changed():
        notices.put_nowait(loop.time())

    roots = RuntimeSkillRoots(changed, throttle_seconds=.05)
    try:
        roots._changed()
        await asyncio.wait_for(notices.get(), 1)
        deadline = roots._next_allowed
        for _ in range(30):
            roots._changed()
        second = await asyncio.wait_for(notices.get(), 1)
        assert second >= deadline
        await roots._pending
        assert roots.revision == 2 and notices.empty()
        await asyncio.sleep(.06)
        roots._changed()
        await asyncio.wait_for(notices.get(), 1)
        assert roots.revision == 3
    finally:
        await roots.aclose()


@pytest.mark.asyncio
async def test_early_timer_wake_waits_for_the_actual_throttle_deadline(monkeypatch):
    clock = [100.0]
    waits, notices = [], []
    roots = RuntimeSkillRoots(lambda: record_notice(), throttle_seconds=.05)
    roots._loop = SimpleNamespace(time=lambda: clock[0])

    async def record_notice():
        notices.append(clock[0])

    async def early_sleep(delay):
        waits.append(delay)
        clock[0] += delay / 2 if len(waits) == 1 else delay

    monkeypatch.setattr(runtime_roots, "asyncio", SimpleNamespace(
        create_task=asyncio.create_task, sleep=early_sleep, CancelledError=asyncio.CancelledError,
    ))
    try:
        roots._changed()
        await roots._pending
        roots._changed()
        await roots._pending
        assert waits == pytest.approx([.05, .025])
        assert notices == pytest.approx([100.0, 100.05])
    finally:
        await roots.aclose()


@pytest.mark.asyncio
async def test_private_file_event_refreshes_receivers_once_and_preserves_captured_authority(tmp_path, monkeypatch):
    extra = tmp_path / "extra"
    files = {}
    for name in ("workflow", "secret"):
        file = extra / name / "SKILL.md"
        file.parent.mkdir(parents=True)
        file.write_text(f"---\nname: {name}\ndescription: Original {name}\n---\nOriginal instructions", encoding="utf8")
        files[name] = file
    first_workspace, second_workspace = tmp_path / "project-a", tmp_path / "project-b"
    first_workspace.mkdir()
    second_workspace.mkdir()
    monkeypatch.setattr(SkillLoader, "_search_dirs", lambda self: [("user", root) for root in self._extra_roots])
    read_text = Path.read_text
    reads = []

    def counted_read(path, *args, **kwargs):
        if path.name == "SKILL.md" and path.is_relative_to(extra):
            reads.append(path)
        return read_text(path, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", counted_read)
    notices = asyncio.Queue()

    async def changed():
        notices.put_nowait(roots.revision)

    roots = RuntimeSkillRoots(changed, throttle_seconds=.05)
    first = SkillManager(SkillLoader(first_workspace), runtime_roots=roots)
    second = SkillManager(SkillLoader(second_workspace), runtime_roots=roots)
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(tmp_path / "settings.json")), {}),))
    first._loader._config_stack = second._loader._config_stack = stack
    try:
        await roots.set_extra_roots([str(extra)])
        await notices.get()
        first.discover()
        second.discover()
        captured = first.snapshot(config_stack=stack)
        executor_authority = object()
        captured.attach_executor_catalog(executor_authority)
        restricted = captured.snapshot(role_config={"config": [{"name": "secret", "enabled": False}]}, config_stack=stack)
        assert restricted.get_meta("secret") is None
        before = len(reads)
        files["workflow"].write_text("---\nname: workflow\ndescription: Edited workflow\n---\nNew instructions", encoding="utf8")
        await asyncio.wait_for(notices.get(), 2)
        assert len(reads) == before, "Watch invalidation must not scan Skill files in the callback"
        assert first.get_meta("workflow").description == "Edited workflow"
        assert second.get_meta("workflow").description == "Edited workflow"
        assert len(reads) - before == 4
        first.list_metas()
        second.list_metas()
        assert len(reads) - before == 4
        assert restricted.get_meta("workflow").description == "Original workflow"
        assert restricted.executor_catalog is executor_authority
        assert captured.get_meta("secret") is not None
        assert second.executor_catalog is None
        assert first._loader._project_root == first_workspace and second._loader._project_root == second_workspace
        refreshed_turn = first.snapshot(config_stack=stack, force_reload=True)
        assert refreshed_turn.get_meta("workflow").description == "Edited workflow"
        assert len(reads) - before == 6
        assert refreshed_turn.executor_catalog is None
        assert first.get_meta("workflow").source_level == "user"
    finally:
        await roots.aclose()
    assert not roots._observer.is_alive()


@pytest.mark.asyncio
async def test_project_skill_roots_watch_invalidates_catalog_through_real_filesystem_events(tmp_path):
    project_a = tmp_path / "repo-a"
    project_b = tmp_path / "repo-b"
    (project_a / ".git").mkdir(parents=True)
    nested_a = project_a / "packages" / "web"
    nested_a.mkdir(parents=True)
    project_b.mkdir()
    (project_b / ".agents" / "skills" / "other-only").mkdir(parents=True)
    (project_b / ".agents" / "skills" / "other-only" / "SKILL.md").write_text(
        "---\nname: other-only\ndescription: Other repo skill\n---\nOther", encoding="utf8"
    )

    user_file = tmp_path / "settings.json"
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(user_file)), {}),))
    watch_roots_a = watchable_project_skill_roots(nested_a, config_stack=stack)
    assert nested_a.resolve() / ".agents" / "skills" in watch_roots_a
    assert project_a.resolve() / ".agents" / "skills" in watch_roots_a
    assert project_a.resolve() / ".minicode" / "skills" in watch_roots_a

    # Managed plugin-only restriction excludes project watch roots.
    restricted_stack = SimpleNamespace(
        requirements=SimpleNamespace(restricts_customization_to_plugins=lambda *_args: True),
        effective_non_project_config=lambda: {},
    )
    assert watchable_project_skill_roots(nested_a, config_stack=restricted_stack) == ()

    notices = asyncio.Queue()

    async def changed():
        notices.put_nowait(roots.revision)

    roots = RuntimeSkillRoots(changed, throttle_seconds=.05)
    host_a = SkillManager(SkillLoader(None), runtime_roots=roots)
    host_a._loader._config_stack = stack
    host_a.discover()
    session_a = host_a.clone_host_catalog()
    detached_project = session_a.clone_host_catalog()
    detached_project.runtime_roots = None
    session_a.adopt_project_snapshot(detached_project.snapshot(nested_a, force_reload=True))

    session_b = host_a.clone_host_catalog()
    detached_b = session_b.clone_host_catalog()
    detached_b.runtime_roots = None
    session_b.adopt_project_snapshot(detached_b.snapshot(project_b, force_reload=True))

    try:
        roots.set_watched_roots("session:a", watch_roots_a)
        # Passive project watching neither leaks into extraRoots nor fires a spurious revision.
        assert roots.roots == ()
        assert roots.revision == 0

        # Capture an active turn snapshot BEFORE disk edits; it must stay isolated/stable.
        active_turn_snapshot = session_a.snapshot(nested_a, config_stack=stack)

        # Unrelated file writes inside the project must not trigger skill invalidation.
        readme = project_a / "README.md"
        readme.write_text("# Unrelated change\n", encoding="utf8")
        await asyncio.sleep(0.15)
        assert roots.revision == 0
        assert notices.empty()
        assert not roots.notify_watched_path_changed(readme, owner_id="session:a", event_type="modified")

        # Create a brand new .agents/skills entry even though .agents did not exist initially.
        created_skill = project_a / ".agents" / "skills" / "r17-created" / "SKILL.md"
        created_skill.parent.mkdir(parents=True)
        created_skill.write_text("---\nname: r17-created\ndescription: Created v1\n---\nBody v1", encoding="utf8")
        first_rev = await asyncio.wait_for(notices.get(), 3)
        assert first_rev == 1
        listed_after_create = session_a.snapshot(nested_a).list_all()
        assert [item["name"] for item in listed_after_create if item["name"] == "r17-created"] == ["r17-created"]
        assert session_a.snapshot(nested_a).get_meta("r17-created").description == "Created v1"
        assert active_turn_snapshot.get_meta("r17-created") is None
        assert [item["name"] for item in session_b.snapshot(project_b).list_all() if item["source_level"] == "workspace"] == ["other-only"]

        # Edit existing project skill description -> coalesced refresh -> next list/turn sees EDIT2.
        await asyncio.sleep(0.08)
        created_skill.write_text("---\nname: r17-created\ndescription: Edited v2\n---\nBody v2", encoding="utf8")
        second_rev = await asyncio.wait_for(notices.get(), 3)
        assert second_rev > first_rev
        assert session_a.snapshot(nested_a).get_meta("r17-created").description == "Edited v2"

        # Delete the skill -> removed from catalog immediately after watch invalidation.
        await asyncio.sleep(0.08)
        created_skill.unlink()
        third_rev = await asyncio.wait_for(notices.get(), 3)
        assert third_rev > second_rev
        assert session_a.snapshot(nested_a).get_meta("r17-created") is None

        # Clear watched roots -> further edits in that directory do not leak notifications.
        # One filesystem operation may produce several native watch batches.
        # Consume preceding delete notifications before measuring edits after clear.
        while not notices.empty():
            notices.get_nowait()
        rev_before_clear = roots.revision
        roots.clear_watched_roots("session:a")
        minicode_skill = nested_a / ".minicode" / "skills" / "after-clear" / "SKILL.md"
        minicode_skill.parent.mkdir(parents=True)
        minicode_skill.write_text("---\nname: after-clear\ndescription: Ignored\n---\nBody", encoding="utf8")
        await asyncio.sleep(0.15)
        assert roots.revision == rev_before_clear
        assert notices.empty()
    finally:
        await roots.aclose()
    assert not roots._observer.is_alive()


@pytest.mark.asyncio
async def test_session_lifecycle_registers_notifies_and_clears_project_skill_watch_roots(tmp_path):
    from backend.ws.session_lifecycle import SessionLifecycle

    project = tmp_path / "bound-project"
    project.mkdir()
    skill_file = project / ".agents" / "skills" / "live" / "SKILL.md"

    notices = asyncio.Queue()

    async def changed():
        notices.put_nowait(roots.revision)

    roots = RuntimeSkillRoots(changed, throttle_seconds=.05)
    skill_manager = SkillManager(SkillLoader(None), runtime_roots=roots)
    sent_payloads = []
    session = SimpleNamespace(
        session_id="ws-skill-owner",
        is_connected=True,
        active_conversation_id="conv-skill-owner",
        skill_manager=skill_manager,
        mcp_manager=None,
        conversation_repo=SimpleNamespace(
            get_conversation_summary=lambda _cid: SimpleNamespace(
                execution_cwd=str(project), worktree_path="", workspace_root=str(project)
            )
        ),
        send_payload=AsyncMock(side_effect=lambda payload, **_kw: sent_payloads.append(payload) or True),
        refresh_tool_registry_if_mcp_changed=lambda **_kw: None,
        _sandbox_capabilities_dirty=False,
    )
    session.invalidate_sandbox_capabilities = lambda: None
    lifecycle = SessionLifecycle(session)
    lifecycle.invalidate_sandbox_capabilities = lambda: None

    try:
        lifecycle.start_file_watcher()
        owner_key = f"session:{session.session_id}"
        assert project.resolve() / ".agents" / "skills" in roots._owner_watched_roots[owner_key]
        assert project.resolve() / ".minicode" / "skills" in roots._owner_watched_roots[owner_key]
        # Neither missing skill root double-schedules WorkspaceFileWatcher's workspace root.
        assert project.resolve() not in roots._scheduled_paths

        await lifecycle.on_file_changed(project / "README.md", "modified", workspace_root=project, conversation_id="conv-skill-owner")
        await asyncio.sleep(0.08)
        assert roots.revision == 0 and notices.empty()

        skill_file.parent.mkdir(parents=True)
        skill_file.write_text("---\nname: live\ndescription: v1\n---\nBody", encoding="utf8")
        await lifecycle.on_file_changed(skill_file, "created", workspace_root=project, conversation_id="conv-skill-owner")
        assert await asyncio.wait_for(notices.get(), 2) >= 1
        assert (project / ".agents" / "skills").resolve() in roots._scheduled_paths

        lifecycle.clear_workspace_runtime()
        assert owner_key not in roots._owner_watched_roots
        assert owner_key not in roots._owner_covered_parents
        assert roots._scheduled_paths == ()
    finally:
        if lifecycle.file_watcher is not None and lifecycle.file_watcher.is_running():
            lifecycle.file_watcher.stop()
        await roots.aclose()


@pytest.mark.asyncio
async def test_existing_extra_root_rename_away_recreation_and_subsequent_edit_keep_emitting_changes(tmp_path):
    extra = tmp_path / "extra-skills"
    extra_skill = extra / "demo-skill" / "SKILL.md"
    extra_skill.parent.mkdir(parents=True)
    extra_skill.write_text("---\nname: demo-skill\ndescription: v1 initial\n---\nInitial", encoding="utf8")

    moved_away = tmp_path / "extra-skills-moved"
    project_a = tmp_path / "project-a"
    project_b = tmp_path / "project-b"
    (project_a / ".agents" / "skills" / "local-a").mkdir(parents=True)
    (project_a / ".agents" / "skills" / "local-a" / "SKILL.md").write_text(
        "---\nname: local-a\ndescription: Only project A\n---\nA", encoding="utf8"
    )
    (project_b / ".agents" / "skills" / "local-b").mkdir(parents=True)
    (project_b / ".agents" / "skills" / "local-b" / "SKILL.md").write_text(
        "---\nname: local-b\ndescription: Only project B\n---\nB", encoding="utf8"
    )

    user_file = tmp_path / "settings.json"
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(user_file)), {}),))
    notices = asyncio.Queue()

    async def changed():
        notices.put_nowait(roots.revision)

    roots = RuntimeSkillRoots(changed, throttle_seconds=0.05)
    manager_a = SkillManager(SkillLoader(project_a), runtime_roots=roots)
    manager_b = SkillManager(SkillLoader(project_b), runtime_roots=roots)
    manager_a._loader._config_stack = stack
    manager_b._loader._config_stack = stack

    try:
        await roots.set_extra_roots([str(extra)])
        assert await asyncio.wait_for(notices.get(), 2) == 1
        assert roots._scheduled_paths == (extra.resolve(),)
        assert roots._is_watch_alive(roots._watches[extra.resolve()])
        assert manager_a.snapshot(project_a, config_stack=stack).get_meta("demo-skill").description == "v1 initial"
        assert manager_b.snapshot(project_b, config_stack=stack).get_meta("demo-skill").description == "v1 initial"

        # 1. Rename away an already-existing extra root -> passive change arrives,
        # catalog removes demo-skill, and watcher falls back to an alive parent watch.
        extra.rename(moved_away)
        rev_removed = await asyncio.wait_for(notices.get(), 3)
        assert rev_removed >= 2
        assert roots._scheduled_paths == (tmp_path.resolve(),)
        assert roots._is_watch_alive(roots._watches[tmp_path.resolve()])
        assert manager_a.snapshot(project_a, config_stack=stack).get_meta("demo-skill") is None
        assert manager_b.snapshot(project_b, config_stack=stack).get_meta("demo-skill") is None

        # Unrelated sibling files under the fallback parent must not trigger notifications.
        await asyncio.sleep(0.08)
        while not notices.empty():
            notices.get_nowait()
        (tmp_path / "unrelated-note.txt").write_text("noise", encoding="utf8")
        await asyncio.sleep(0.15)
        assert notices.empty()

        # 2. Recreate the extra root at the original path on a new inode with a SKILL.md ->
        # notification arrives passively before any list/discover call and watch reattaches to extra.
        extra_skill.parent.mkdir(parents=True)
        extra_skill.write_text("---\nname: demo-skill\ndescription: v2 recreated\n---\nRecreated", encoding="utf8")
        rev_recreated = await asyncio.wait_for(notices.get(), 3)
        assert rev_recreated > rev_removed
        assert roots._scheduled_paths == (extra.resolve(),)
        assert roots._is_watch_alive(roots._watches[extra.resolve()])
        assert manager_a.snapshot(project_a, config_stack=stack).get_meta("demo-skill").description == "v2 recreated"
        assert manager_b.snapshot(project_b, config_stack=stack).get_meta("demo-skill").description == "v2 recreated"

        # 3. Subsequent edit inside the recreated root continues emitting passive changes
        # while keeping project A and project B ownership isolated.
        await asyncio.sleep(0.08)
        while not notices.empty():
            notices.get_nowait()
        extra_skill.write_text("---\nname: demo-skill\ndescription: v3 updated\n---\nUpdated", encoding="utf8")
        rev_updated = await asyncio.wait_for(notices.get(), 3)
        assert rev_updated > rev_recreated
        snap_a = manager_a.snapshot(project_a, config_stack=stack)
        snap_b = manager_b.snapshot(project_b, config_stack=stack)
        assert snap_a.get_meta("demo-skill").description == "v3 updated"
        assert snap_b.get_meta("demo-skill").description == "v3 updated"
        assert snap_a.get_meta("local-a") is not None and snap_a.get_meta("local-b") is None
        assert snap_b.get_meta("local-b") is not None and snap_b.get_meta("local-a") is None
    finally:
        await roots.aclose()
    assert not roots._observer.is_alive()


@pytest.mark.asyncio
async def test_clearing_last_project_root_retires_queued_native_notification(tmp_path, monkeypatch):
    changed = AsyncMock()
    roots = RuntimeSkillRoots(changed)
    monkeypatch.setattr(roots, "_rebuild_observer", lambda **kwargs: None)
    try:
        roots.set_watched_roots("owner", [tmp_path / ".agents/skills"])
        # A native observer has already posted onto the event loop when the
        # owner leaves its workspace. The queued callback must see retirement.
        asyncio.get_running_loop().call_soon(roots._on_watch_event)
        roots.clear_watched_roots("owner")
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        changed.assert_not_awaited()
        assert roots.revision == 0 and roots._pending is None
    finally:
        await roots.aclose()


@pytest.mark.asyncio
async def test_clearing_last_project_root_cancels_pending_batch_but_keeps_other_owners(tmp_path, monkeypatch):
    waits, release, _ = _controlled_cooldown(monkeypatch)
    changed = AsyncMock()
    roots = RuntimeSkillRoots(changed)
    monkeypatch.setattr(roots, "_rebuild_observer", lambda **kwargs: None)
    try:
        roots.set_watched_roots("owner", [tmp_path / ".agents/skills"])
        roots._changed()
        await roots._pending
        assert changed.await_count == 1
        roots._changed()
        await asyncio.wait_for(waits.get(), 1)
        pending = roots._pending
        roots.clear_watched_roots("owner")
        with pytest.raises(asyncio.CancelledError):
            await pending
        assert roots._pending is None and not roots._dirty
        release.set()
        roots.set_watched_roots("remaining", [tmp_path / "other/.agents/skills"])
        roots.set_watched_roots("owner", [tmp_path / ".agents/skills"])
        roots.clear_watched_roots("owner")
        roots._on_watch_event()
        await roots._pending
        assert changed.await_count == 2
    finally:
        await roots.aclose()
