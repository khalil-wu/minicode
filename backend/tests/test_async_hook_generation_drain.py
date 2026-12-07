import asyncio

import pytest

from backend.hooks.manager import HookManager
from backend.hooks.models import HookEvent


@pytest.mark.asyncio
async def test_pending_hook_settles_in_original_generation_after_runtime_adoption():
    original = HookManager()
    retained = original.fork_for_turn(workspace_root=None)
    replacement = HookManager()
    release = asyncio.Event()
    task = asyncio.create_task(release.wait())
    original._track_async_task(task, HookEvent.POST_MODEL_REQUEST)
    assert retained.pending_async_hooks == original.pending_async_hooks == 1
    original.adopt_session_runtime(replacement)
    assert original.pending_async_hooks == 0
    release.set()
    await task
    async with asyncio.timeout(1):
        await retained.drain_async_hooks()
    assert retained.pending_async_hooks == original.pending_async_hooks == 0


@pytest.mark.asyncio
async def test_drain_retains_newly_scheduled_hook_in_the_same_session():
    manager = HookManager()
    first_started, release_second = asyncio.Event(), asyncio.Event()
    async def first():
        first_started.set()
        second = asyncio.create_task(release_second.wait())
        manager._track_async_task(second, HookEvent.POST_MODEL_REQUEST)
    manager._track_async_task(asyncio.create_task(first()), HookEvent.POST_MODEL_REQUEST)
    draining = asyncio.create_task(manager.drain_async_hooks())
    await first_started.wait()
    await asyncio.sleep(0)
    assert not draining.done()
    release_second.set()
    await asyncio.wait_for(draining, 1)
    assert manager.pending_async_hooks == 0
