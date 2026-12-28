from __future__ import annotations

import asyncio
from copy import deepcopy
from types import SimpleNamespace

import pytest

from backend.permissions.context import PermissionContext
from backend.ws import session_lifecycle as lifecycle_module
from backend.ws.session_lifecycle import SessionLifecycle


def _owned_lifecycle(workspace):
    owner = SimpleNamespace(
        session_id='probe-publication-session', active_conversation_id='probe-owner', root=workspace,
        permission_context=PermissionContext(mode='bypass'), skill_manager=None,
        is_connected=False, config=object(),
    )
    lifecycle = SessionLifecycle(owner)
    lifecycle.workspace_root_for_conversation = lambda: owner.root
    messages = []

    def payload(**kwargs):
        return {'workspace_root': str(owner.root), 'probe': deepcopy(lifecycle.sandbox_capability_payload)}

    async def send(message, **kwargs):
        messages.append(deepcopy(message))

    owner.runtime_capabilities_payload = payload
    owner.send_payload = send
    return owner, lifecycle, messages


@pytest.mark.asyncio
async def test_completed_current_probe_publishes_before_its_task_settles(tmp_path, monkeypatch):
    owner, lifecycle, messages = _owned_lifecycle(tmp_path)
    expected = {'probe_workspace': str(tmp_path)}

    def probe(workspace, permission):
        return expected

    async def thread_operation(function, *args, **kwargs):
        if function is probe:
            return function(*args, **kwargs)
        # Let the probe complete while this sender is already scheduled.
        # Awaiting a completed Task must observe its published result even
        # before deferred done callbacks receive their next loop turn.
        await asyncio.sleep(0)
        return owner.config, None, []

    monkeypatch.setattr(lifecycle_module, 'sandbox_capability_for_context', probe)
    monkeypatch.setattr(lifecycle_module, 'to_thread_cancel_safe', thread_operation)
    try:
        await lifecycle.send_runtime_capabilities(source='workspace.activate')
        task = lifecycle.sandbox_capability_task
        assert task is not None and task.done()
        assert await asyncio.wait_for(task, 1) == expected
        assert lifecycle.sandbox_capability_payload == expected
        assert messages[-1]['probe'] == expected
    finally:
        await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_retired_probe_cannot_overwrite_a_new_generation_of_the_same_workspace(tmp_path, monkeypatch):
    root_a, root_b = tmp_path / 'a', tmp_path / 'b'
    root_a.mkdir()
    root_b.mkdir()
    owner, lifecycle, messages = _owned_lifecycle(root_a)
    probes = []
    sender = None

    def probe(workspace, permission):
        raise AssertionError('The controlled async worker owns probe completion')

    async def thread_operation(function, *args, **kwargs):
        if function is probe:
            completion = asyncio.get_running_loop().create_future()
            probes.append((args[0], completion))
            return await completion
        await asyncio.sleep(0)
        return owner.config, None, []

    async def wait_for_probes(count):
        async def reached():
            while len(probes) < count:
                await asyncio.sleep(0)
        await asyncio.wait_for(reached(), 1)

    monkeypatch.setattr(lifecycle_module, 'sandbox_capability_for_context', probe)
    monkeypatch.setattr(lifecycle_module, 'to_thread_cancel_safe', thread_operation)
    try:
        sender = asyncio.create_task(lifecycle.send_runtime_capabilities(source='test'))
        await wait_for_probes(1)
        owner.root = root_b
        await lifecycle.send_runtime_capabilities(source='workspace.activate')
        await wait_for_probes(2)
        owner.root = root_a
        await lifecycle.send_runtime_capabilities(source='workspace.activate')
        await wait_for_probes(3)
        assert [workspace for workspace, _ in probes] == [root_a, root_b, root_a]

        current = lifecycle.sandbox_capability_task
        fresh = {'probe_workspace': str(root_a), 'probe_generation': 'fresh-a'}
        probes[2][1].set_result(fresh)
        assert await asyncio.wait_for(current, 1) == fresh
        await asyncio.sleep(0)
        assert lifecycle.sandbox_capability_payload == fresh

        retired = {'probe_workspace': str(root_a), 'probe_generation': 'retired-a'}
        probes[0][1].set_result(retired)
        await asyncio.wait_for(sender, 1)
        assert lifecycle.sandbox_capability_payload == fresh
        assert not any(message['probe'] == retired for message in messages)
    finally:
        for workspace, completion in probes:
            if not completion.done():
                completion.set_result({'probe_workspace': str(workspace), 'probe_generation': 'cleanup'})
        tasks = [*lifecycle._retired_workspace_tasks]
        if lifecycle.sandbox_capability_task is not None:
            tasks.append(lifecycle.sandbox_capability_task)
        if sender is not None:
            tasks.append(sender)
        await asyncio.gather(*tasks, return_exceptions=True)
