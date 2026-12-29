"""Synthetic CLI connections only. No native login, device or user keychain."""
from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
import threading

from fastapi import FastAPI
import httpx
import pytest

from backend.api import routes_official_agents
from backend.security.credential_backend import CredentialBackendError, CredentialDeleteRefused, CredentialNotFoundError
from backend.services import official_agents_service as agents

FIRST, SECOND = "GLM_API_KEY", "ZHIPU_API_KEY"


class Store:
    def __init__(self):
        self.data = {}
        self.calls = []
        self.modes = []
        self.after_set = None
        self.deny_read = self.deny_delete = False

    def backend(self, *, store_mode, file_path):
        self.modes.append(store_mode)
        return self, (CredentialBackendError,), (CredentialNotFoundError,)

    def get_password(self, service, key):
        self.calls.append(("get", service, key))
        if self.deny_read:
            raise CredentialBackendError("private simulated storage failure")
        return self.data.get((service, key))

    def set_password(self, service, key, value):
        self.calls.append(("set", service, key))
        self.data[service, key] = value
        if self.after_set:
            self.after_set(service, key)

    def delete_password(self, service, key):
        self.calls.append(("delete", service, key))
        if self.deny_delete:
            raise CredentialDeleteRefused("private simulated refusal")
        self.data.pop((service, key), None)


@pytest.fixture
def isolated(tmp_path, monkeypatch):
    store = Store()
    monkeypatch.setattr(agents, "resolve_credential_store_mode", lambda: "auto")
    monkeypatch.setattr(agents, "load_credential_backend", store.backend)
    # Stop after the real persistence and snapshot operation. Never contact a vendor.
    monkeypatch.setattr(agents.OfficialAgentsService, "_start_operation", lambda self, cid, kind: self.get_connection(cid))
    return agents.OfficialAgentsService(state_dir=tmp_path / "state"), store


async def create(service):
    return (await service.create({"provider": "glm", "binary_path": sys.executable}))["connection"]["id"]


def launch(service, cid):
    env = service.connection_launch_spec(cid)["env"]
    return {name: env[name] for name in (FIRST, SECOND) if name in env}


@pytest.mark.asyncio
async def test_env_api_scopes_equal_names_to_their_connections_and_only_lists_metadata(isolated, monkeypatch):
    service, store = isolated
    a, b = await create(service), await create(service)
    monkeypatch.setattr(routes_official_agents, "get_official_agents_service", lambda: service)
    app = FastAPI()
    app.include_router(routes_official_agents.router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://fixture.test/api/official-agents/") as http:
        for cid, value in [(a, "synthetic-a"), (b, "synthetic-b")]:
            result = await http.post(f"{cid}/env", json={"env": {FIRST: value}})
            assert result.status_code == 200
            assert result.json()["connection"]["auth"]["configured_env_vars"] == [FIRST]
            assert value not in result.text
            index = service._secret_file(cid)
            assert value not in index.read_text()
            assert value not in service.config_path.read_text()
            if os.name != "nt":
                assert stat.S_IMODE(index.stat().st_mode) == 0o600
                assert stat.S_IMODE(index.parent.stat().st_mode) == 0o700
        assert len({owner for owner, key in store.data if key == FIRST}) == 2
        assert store.modes == ["keyring", "keyring"]
        store.calls.clear()
        store.deny_read = True
        for endpoint in ("", a, b):
            result = await http.get(endpoint, follow_redirects=True)
            assert result.status_code == 200 and "synthetic-" not in result.text
            assert result.headers["cache-control"] == "no-store"
        assert not store.calls and store.modes == ["keyring", "keyring"]
        result = await http.post(f"{a}/env", json={"env": {FIRST: "synthetic-c"}})
        assert result.status_code == 503
        assert "private" not in result.text and "synthetic" not in result.text
        with pytest.raises(agents.OfficialAgentError, match="安全存储"):
            launch(service, b)
        store.deny_read = False
    await service.close()
    reopened = agents.OfficialAgentsService(state_dir=service.state_dir)
    assert launch(reopened, a) == {FIRST: "synthetic-a"}
    assert launch(reopened, b) == {FIRST: "synthetic-b"}
    await reopened.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["write", "readback"])
async def test_partial_save_or_failed_readback_restores_the_previous_family(isolated, failure):
    service, store = isolated
    cid = await create(service)
    initial = {FIRST: "initial-a", SECOND: "initial-b"}
    await service.set_env_secrets(cid, initial)
    index = service._secret_file(cid)
    before = index.read_bytes()

    def interrupt(owner, key):
        if key == SECOND:
            store.after_set = None
            if failure == "write":
                raise CredentialBackendError("private simulated failure after writing")
            store.data[owner, key] = "stale"

    store.after_set = interrupt
    with pytest.raises(agents.OfficialAgentError) as denied:
        await service.set_env_secrets(cid, {FIRST: "new-a", SECOND: "new-b"})
    assert denied.value.status_code == 503 and "private" not in str(denied.value)
    assert launch(service, cid) == initial
    assert index.read_bytes() == before
    await service.set_env_secrets(cid, {FIRST: "replacement"})
    assert launch(service, cid) == {FIRST: "replacement", SECOND: "initial-b"}
    await service.set_env_secrets(cid, {FIRST: ""})
    assert launch(service, cid) == {SECOND: "initial-b"}
    await service.close()


@pytest.mark.asyncio
async def test_legacy_file_is_changed_only_after_all_credentials_are_verified(isolated):
    service, store = isolated
    cid = await create(service)
    path = service._secret_file(cid)
    path.parent.mkdir(parents=True)
    old = {FIRST: "first-old", SECOND: "second-old"}
    path.write_text(json.dumps(old), encoding="utf-8")
    if os.name != "nt":
        path.chmod(0o644)
    original = path.read_bytes()
    assert service.get_connection(cid)["connection"]["auth"]["configured_env_vars"] == sorted(old)
    assert launch(service, cid) == old
    assert not store.calls and path.read_bytes() == original
    store.deny_read = True
    with pytest.raises(agents.OfficialAgentError):
        await service.set_env_secrets(cid, {FIRST: "replacement"})
    assert path.read_bytes() == original
    store.deny_read = False
    observed = []

    def stale(owner, key):
        observed.append(path.read_bytes() == original)
        if key == SECOND:
            store.after_set = None
            store.data.pop((owner, key))

    store.after_set = stale
    with pytest.raises(agents.OfficialAgentError):
        await service.set_env_secrets(cid, {FIRST: "replacement"})
    assert observed == [True, True]
    assert not store.data and path.read_bytes() == original
    await service.set_env_secrets(cid, {FIRST: "replacement"})
    assert launch(service, cid) == {FIRST: "replacement", SECOND: "second-old"}
    assert all(value not in path.read_text() for value in [*old.values(), "replacement"])
    if os.name != "nt":
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
    await service.close()


@pytest.mark.asyncio
async def test_removal_is_atomic_with_permission_denial_and_failed_config_publication(isolated, monkeypatch):
    service, store = isolated
    a, b = await create(service), await create(service)
    values = {FIRST: "fixture-a", SECOND: "fixture-a2"}
    await service.set_env_secrets(a, values)
    await service.set_env_secrets(b, {FIRST: "fixture-b"})
    index = service._secret_file(a)
    original = index.read_bytes()
    store.deny_delete = True
    with pytest.raises(agents.OfficialAgentError) as failure:
        await service.remove(a)
    assert failure.value.status_code == 503 and "private" not in str(failure.value)
    assert index.read_bytes() == original
    assert launch(service, a) == values
    store.deny_delete = False
    with monkeypatch.context() as scoped:
        def deny(rows):
            raise OSError("synthetic config failure")
        scoped.setattr(service, "_write", deny)
        with pytest.raises(agents.OfficialAgentError):
            await service.remove(a)
    assert index.read_bytes() == original and launch(service, a) == values
    assert (await service.remove(a))["removed"] is True
    assert not index.exists() and list(store.data.values()) == ["fixture-b"]
    with pytest.raises(agents.OfficialAgentError) as gone:
        service.connection_launch_spec(a)
    assert gone.value.status_code == 404
    assert launch(service, b) == {FIRST: "fixture-b"}
    await service.close()


@pytest.mark.asyncio
async def test_independent_handles_serialize_edits_while_a_cancelled_prompt_rolls_back(isolated):
    service, store = isolated
    other = agents.OfficialAgentsService(state_dir=service.state_dir)
    cid = await create(service)
    await asyncio.gather(service.set_env_secrets(cid, {FIRST: "fixture-a"}),
                         other.set_env_secrets(cid, {SECOND: "fixture-b"}))
    initial = {FIRST: "fixture-a", SECOND: "fixture-b"}
    assert launch(service, cid) == initial
    started = threading.Event()
    release = threading.Event()

    def wait_for_prompt(owner, key):
        store.after_set = None
        started.set()
        assert release.wait(4)

    store.after_set = wait_for_prompt
    pending = asyncio.create_task(service.set_env_secrets(cid, {FIRST: "pending-value"}))
    try:
        assert await asyncio.to_thread(started.wait, 3)
        # Metadata must not wait for the active keychain operation or ask again.
        before = len(store.calls)
        assert other.get_connection(cid)["connection"]["auth"]["configured_env_vars"] == sorted(initial)
        assert len(store.calls) == before
        pending.cancel()
        await asyncio.sleep(0)
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await pending
    assert launch(other, cid) == initial
    await other.close()
    await service.close()


@pytest.mark.asyncio
async def test_connection_identity_is_rechecked_before_replacing_a_legacy_file(isolated):
    service, store = isolated
    cid = await create(service)
    index = service._secret_file(cid)
    index.parent.mkdir(parents=True)
    index.write_text(json.dumps({FIRST: "legacy-value"}))
    original = index.read_bytes()

    def replace_owner(owner, key):
        store.after_set = None
        service._write([])

    store.after_set = replace_owner
    with pytest.raises(agents.OfficialAgentError):
        await service.set_env_secrets(cid, {FIRST: "new-value"})
    assert not store.data and index.read_bytes() == original
    await service.close()


@pytest.mark.asyncio
async def test_wrong_owner_damaged_or_linked_index_is_never_used_to_release_a_key(isolated):
    service, store = isolated
    a, b = await create(service), await create(service)
    await service.set_env_secrets(a, {FIRST: "first-connection"})
    first = service._secret_file(a)
    second = service._secret_file(b)
    store.calls.clear()

    async def rejected():
        assert not service.get_connection(b)["connection"]["auth"].get("configured_env_vars")
        with pytest.raises(agents.OfficialAgentError):
            launch(service, b)
        with pytest.raises(agents.OfficialAgentError):
            await service.set_env_secrets(b, {FIRST: "new-value"})
        assert not store.calls

    for content in (first.read_bytes(), b"{broken"):
        second.write_bytes(content)
        await rejected()
        assert second.read_bytes() == content
    if os.name != "nt":
        second.write_bytes(b'{"GLM_API_KEY":"legacy-value"}')
        second.chmod(0o666)
        await rejected()
        second.unlink()
        second.symlink_to(first)
        try:
            await rejected()
        finally:
            second.unlink()
    assert launch(service, a) == {FIRST: "first-connection"}
    await service.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["ephemeral", "file"])
async def test_explicit_storage_modes_use_the_existing_backend_without_contacting_keychain(tmp_path, monkeypatch, mode):
    # Both choices are explicit. Only the temporary test directory can hold a file.
    monkeypatch.setattr(agents, "resolve_credential_store_mode", lambda: mode)
    monkeypatch.setattr(agents.OfficialAgentsService, "_start_operation", lambda self, cid, kind: self.get_connection(cid))
    service = agents.OfficialAgentsService(state_dir=tmp_path / "state")
    cid = await create(service)
    try:
        await service.set_env_secrets(cid, {FIRST: "synthetic-only"})
        assert launch(service, cid) == {FIRST: "synthetic-only"}
        credentials = service.state_dir / "credentials.json"
        assert credentials.exists() == (mode == "file")
        if credentials.exists() and os.name != "nt":
            assert stat.S_IMODE(credentials.stat().st_mode) == 0o600
        assert "synthetic-only" not in service._secret_file(cid).read_text()
        await service.remove(cid)
        assert not service._secret_file(cid).exists()
        if credentials.exists():
            assert "synthetic-only" not in credentials.read_text()
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_newer_legacy_file_survives_a_stale_in_flight_save(isolated):
    service, store = isolated
    cid = await create(service)
    index = service._secret_file(cid)
    index.parent.mkdir(parents=True)
    index.write_text(json.dumps({FIRST: "initial"}))
    replacement = json.dumps({FIRST: "newer-value"})

    def replace_index(owner, key):
        store.after_set = None
        index.write_text(replacement)

    store.after_set = replace_index
    with pytest.raises(agents.OfficialAgentError) as error:
        await service.set_env_secrets(cid, {FIRST: "stale-save"})
    assert error.value.status_code == 409
    assert index.read_text() == replacement and not store.data
    await service.close()


@pytest.mark.asyncio
async def test_only_the_refreshed_connection_reads_each_credential_once(tmp_path, monkeypatch):
    from contextlib import asynccontextmanager

    store = Store()
    monkeypatch.setattr(agents, "resolve_credential_store_mode", lambda: "auto")
    monkeypatch.setattr(agents, "load_credential_backend", store.backend)
    started = []

    @asynccontextmanager
    async def client(spec):
        started.append(spec["profile_path"])
        assert spec["env"][FIRST] == "value-a"
        assert spec["env"][SECOND] == "value-b"

        class Agent:
            initialize_result = {"agentInfo": {"version": "1.0"}}

            async def request(self, method, params=None, **kwargs):
                assert method == "session/new"
                assert params["cwd"] == spec["cwd"]
                return {"models": {"availableModels": [{"modelId": "model-one"}]}}

        yield Agent()

    service = agents.OfficialAgentsService(state_dir=tmp_path / "state", client_factory=client)
    try:
        owners = []
        scopes = []
        for _ in range(3):
            cid = await create(service)
            owners.append(cid)
            await service.set_env_secrets(cid, {FIRST: "value-a", SECOND: "value-b"})
            await service._tasks[cid]
            assert service.get_connection(cid)["connection"]["can_run"]
            scopes.append(store.calls[-1][1])
        assert len(set(scopes)) == len(owners)
        started.clear()
        store.calls.clear()
        for _ in range(3):
            assert len(service.list_connections()["connections"]) == 3
            for cid in owners:
                assert service.get_connection(cid)["connection"]["models"][0]["id"] == "model-one"
        await service.refresh_all_quotas(force=True)
        # ACP agents without a quota API require no credential reads.
        await service.refresh_quota(owners[0], force=True)
        assert store.calls == [] and started == []
        await service.start(owners[1], "refresh")
        await service._tasks[owners[1]]
        assert started == [str(service.state_dir / "official-agents" / "glm" / owners[1])]
        expected = [("get", scopes[1], FIRST), ("get", scopes[1], SECOND)]
        assert store.calls == expected
        store.calls.clear()
        store.deny_read = True
        await service.start(owners[1], "refresh")
        await service._tasks[owners[1]]
        assert store.calls == expected[:1]
        assert len(started) == 1
        assert service.get_connection(owners[1])["connection"]["state"] == "error"
        assert service.get_connection(owners[0])["connection"]["can_run"]
        store.calls.clear()
        store.deny_read = False
        await service.start(owners[1], "refresh")
        await service._tasks[owners[1]]
        assert store.calls == expected and len(started) == 2
        assert service.get_connection(owners[1])["connection"]["can_run"]
    finally:
        await service.close()


@pytest.fixture
def protected_acp(tmp_path, monkeypatch):
    """A real service and vault with a synthetic ACP peer, never a vendor process."""
    from contextlib import asynccontextmanager
    from types import SimpleNamespace

    store = Store()
    monkeypatch.setattr(agents, "resolve_credential_store_mode", lambda: "auto")
    monkeypatch.setattr(agents, "load_credential_backend", store.backend)
    fixture = SimpleNamespace(store=store, launches=[], model="one", block=None)

    @asynccontextmanager
    async def client(spec):
        fixture.launches.append(spec["cwd"])

        class Agent:
            initialize_result = {"agentInfo": {"version": "1.0"}}

            async def request(self, method, params=None, **kwargs):
                assert method == "session/new"
                assert params == {"cwd": spec["cwd"], "mcpServers": []}
                if fixture.block:
                    fixture.block.set()
                    await asyncio.Event().wait()
                return {"models": {"availableModels": [
                    {"modelId": fixture.model, "name": "Public model", "description": "runtime only"},
                ]}}

        yield Agent()

    def open_service():
        return agents.OfficialAgentsService(state_dir=tmp_path / "state", client_factory=client)

    async def save(service, cid, value):
        await service.set_env_secrets(cid, {FIRST: value})
        await service._tasks[cid]
        assert service.get_connection(cid)["connection"]["can_run"]

    async def restart(service):
        await service.close()
        store.calls.clear()
        fixture.launches.clear()
        restored = open_service()
        await restored.warm_enabled_connections()
        assert not fixture.launches and not store.calls and not restored._tasks
        return restored

    fixture.open = open_service
    fixture.save = save
    fixture.restart = restart
    return fixture


@pytest.mark.asyncio
async def test_restored_acp_catalog_is_not_auth_and_only_the_used_owner_is_verified(protected_acp, tmp_path):
    f = protected_acp
    service = f.open()
    try:
        a, b = await create(service), await create(service)
        await f.save(service, a, "synthetic-first")
        a_scope = f.store.calls[-1][1]
        await f.save(service, b, "synthetic-second")
        source = service._catalog(a).path
        assert "synthetic" not in source.read_text() and "runtime only" not in source.read_text()
        if os.name != "nt":
            assert stat.S_IMODE(source.stat().st_mode) == 0o600
        service = await f.restart(service)
        for item in service.list_connections()["connections"]:
            assert item["state"] == "unverified" and not item["can_run"] and item["verify_on_use"]
            assert item["auth"]["status"] == "unknown"
            assert item["models"] == [{"id": "one", "name": "Public model", "reasoning_efforts": []}]
        assert not f.store.calls
        binding = {"connection_id": a, "provider": "glm", "model": "one"}
        with pytest.raises(agents.OfficialAgentError):
            await service.turn_launch_spec({**binding, "provider": "qoder"}, str(tmp_path))
        assert not f.store.calls
        spec = await service.turn_launch_spec(binding, str(tmp_path))
        assert spec["env"][FIRST] == "synthetic-first" and spec["cwd"] == str(tmp_path)
        assert f.store.calls == [("get", a_scope, FIRST)]
        assert f.launches == [str(service.state_dir / "official-agents" / "glm" / a / "setup")]
        assert service.get_connection(a)["connection"]["can_run"]
        f.store.deny_read = True
        with pytest.raises(agents.OfficialAgentError, match="安全存储"):
            await service.turn_launch_spec({**binding, "connection_id": b}, str(tmp_path))
        blocked = service.get_connection(b)["connection"]
        assert blocked["state"] == "error" and not blocked.get("verify_on_use") and not blocked["models"]
        assert service.get_connection(a)["connection"]["can_run"] and len(f.launches) == 1
        f.store.deny_read = False
        await service.start(b, "refresh")
        await service._tasks[b]
        assert service.get_connection(b)["connection"]["can_run"]
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_cached_model_must_still_be_advertised_and_cancelled_probe_can_retry(protected_acp, tmp_path):
    f = protected_acp
    service = f.open()
    try:
        cid = await create(service)
        await f.save(service, cid, "synthetic-cancel")
        service = await f.restart(service)
        binding = {"connection_id": cid, "provider": "glm", "model": "one"}
        f.block = asyncio.Event()
        task = asyncio.create_task(service.turn_launch_spec(binding, str(tmp_path)))
        await asyncio.wait_for(f.block.wait(), timeout=5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert service.get_connection(cid)["connection"]["verify_on_use"]
        f.block = None
        f.model = "two"
        for _ in range(2):
            with pytest.raises(agents.OfficialAgentError, match="模型不再可用"):
                await service.turn_launch_spec(binding, str(tmp_path))
        assert len(f.store.calls) == 2
        assert service.get_connection(cid)["connection"]["models"][0]["id"] == "two"
        accepted = await service.turn_launch_spec({**binding, "model": "two"}, str(tmp_path))
        assert accepted["env"][FIRST] == "synthetic-cancel"
        assert len(f.store.calls) == 3 and len(f.launches) == 2
    finally:
        await service.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid", ["expired", "foreign", "malformed", "new_index", "oversize"])
async def test_invalid_catalog_never_advertises_stale_models_or_autoreads_credentials(protected_acp, invalid):
    f = protected_acp
    service = f.open()
    try:
        a, b = await create(service), await create(service)
        await f.save(service, a, "synthetic-a")
        f.model = "two"
        await f.save(service, b, "synthetic-b")
        data = service._catalog(a).path
        if invalid == "expired":
            payload = json.loads(data.read_text())
            payload["saved"] = 0
            data.write_text(json.dumps(payload))
        elif invalid == "foreign":
            data.write_bytes(service._catalog(b).path.read_bytes())
        elif invalid == "malformed":
            data.write_text("{")
        elif invalid == "new_index":
            index = service._secret_file(a)
            agents.atomic_write_text(index, index.read_text(), mode=0o600)
        elif invalid == "oversize":
            data.write_text(" " * (1024 * 1024 + 1))
        service = await f.restart(service)
        assert not service.get_connection(a)["connection"]["models"]
        assert service.get_connection(b)["connection"]["models"][0]["id"] == "two"
        assert not f.store.calls
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_account_edits_drop_only_the_affected_catalog_and_preserve_cli_warmup(protected_acp):
    f = protected_acp
    service = f.open()
    try:
        a, b = await create(service), await create(service)
        await f.save(service, a, "synthetic-a")
        await f.save(service, b, "synthetic-b")
        original = service._catalog(a).path
        other = service._catalog(b).path
        f.model = "replacement"
        await f.save(service, a, "synthetic-updated")
        assert json.loads(original.read_text())["models"][0]["id"] == "replacement"
        await service.update(a, {"enabled": False})
        assert not original.exists() and other.exists()
        service = await f.restart(service)
        assert service.get_connection(a)["connection"]["state"] == "disabled"
        await service.update(a, {"enabled": True})
        assert not f.store.calls
        await service.start(a, "refresh")
        await service._tasks[a]
        assert original.exists()
        await service.update(a, {"binary_path": str(service.state_dir / "absent")})
        assert not original.exists() and other.exists()
        service = await f.restart(service)
        assert service.get_connection(a)["connection"]["state"] == "not_installed"
        await service.remove(b)
        assert not other.exists()
        cli = await create(service)
        await service.close()
        service = f.open()
        f.store.calls.clear()
        await service.warm_enabled_connections()
        assert set(service._tasks) == {cli}
        await service._tasks[cli]
        assert service.get_connection(cli)["connection"]["can_run"] and not f.store.calls
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_racing_credential_replacement_cannot_register_an_old_turn(protected_acp, tmp_path):
    f = protected_acp
    service = f.open()
    try:
        cid = await create(service)
        await f.save(service, cid, "synthetic-old")
        service = await f.restart(service)
        binding = {"connection_id": cid, "provider": "glm", "model": "one"}
        launch = await service.turn_launch_spec(binding, str(tmp_path))
        await f.save(service, cid, "synthetic-new")
        with pytest.raises(agents.OfficialAgentError, match="连接状态已变更"):
            service.register_session(cid, lambda: None, catalog_owner=launch["catalog_owner"])
        assert not service._sessions.get(cid)
        current = await service.turn_launch_spec(binding, str(tmp_path))
        assert current["env"][FIRST] == "synthetic-new"
        unregister = service.register_session(cid, lambda: None, catalog_owner=current["catalog_owner"])
        unregister()
        service = await f.restart(service)
        service._secret_file(cid).unlink()
        with pytest.raises(agents.OfficialAgentError, match="连接状态已变更"):
            await service.turn_launch_spec(binding, str(tmp_path))
        assert not f.store.calls and not f.launches
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_catalog_never_copies_private_runtime_fields_or_follows_a_link(protected_acp, tmp_path):
    f = protected_acp
    service = f.open()
    try:
        cid = await create(service)
        await f.save(service, cid, "private-value")
        catalog = service._catalog(cid)
        spec = await service._setup_spec(cid)
        catalog.filter_and_save(spec, [
            {"id": "public", "name": "private-value", "reasoning_efforts": ["low", "private-value"]},
            {"id": "private-value", "name": "not public"},
        ], {FIRST})
        assert "private-value" not in catalog.path.read_text()
        assert catalog.read(spec["catalog_owner"]) == [{"id": "public", "name": "public", "reasoning_efforts": ["low"]}]
        destination = tmp_path / "untouched"
        destination.write_text("intact")
        catalog.path.unlink()
        try:
            catalog.path.symlink_to(destination)
        except OSError:
            pytest.skip("Creating a fixture symlink is unsupported")
        try:
            catalog.filter_and_save(spec, [{"id": "new"}], {FIRST})
            assert not catalog.read(spec["catalog_owner"])
            catalog.discard()
            assert catalog.path.is_symlink() and destination.read_text() == "intact"
        finally:
            catalog.path.unlink(missing_ok=True)
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_restored_binding_probes_on_first_real_admission_and_not_on_selection(protected_acp, tmp_path, monkeypatch):
    from fastapi import Response
    from backend.agent.message import AgentEvent
    from backend.api import routes_official_conversations as routes
    from backend.official_agents.session_store import OfficialSessionStore
    from backend.tests.official_agents.test_official_agent_conversation import official_session

    f = protected_acp
    service = f.open()
    try:
        cid = await create(service)
        await f.save(service, cid, "synthetic-verified")
        service = await f.restart(service)
        async with official_session(tmp_path, monkeypatch) as (host, socket, _, _, conversation_id):
            monkeypatch.setattr("backend.official_agents.session_runner.get_official_agents_service", lambda: service)
            monkeypatch.setattr(routes, "get_official_agents_service", lambda: service)
            bindings = OfficialSessionStore(host.conversation_repo)
            bindings.rebind(conversation_id, connection_id=cid, provider="glm", label="Local", model="one")
            initial = await routes.get_official_conversation(conversation_id, Response(), session_id=host.session_id)
            assert initial["unavailable_reason"] is None
            assert initial["connection"]["state"] == "unverified" and not initial["connection"]["can_run"]
            await routes.set_official_conversation_model(
                conversation_id, routes.OfficialConversationModel(model="one"), session_id=host.session_id,
            )
            assert not f.store.calls and not f.launches
            sessions = []

            async def driver(spec, *, prompt, session_id, model, emit, approve, save_session):
                assert spec["env"][FIRST] == "synthetic-verified" and model == "one"
                assert "verified_on_use" not in spec
                sessions.append(session_id)
                await save_session("native-glm")
                await emit(AgentEvent.agent_message_started(item_id="answer"))
                await emit(AgentEvent.agent_message_completed("local reply", item_id="answer"))
                return {"status": "completed"}

            monkeypatch.setattr("backend.official_agents.session_runner.run_official_turn", driver)
            for number in range(2):
                await host.start_agent_run(f"message {number}", conversation_id=conversation_id,
                    metadata={"assistant_message_id": f"answer-{number}", "user_message_id": f"input-{number}"})
                await asyncio.wait_for(asyncio.shield(host.run_manager.run_tasks[conversation_id]), 10)
                async with asyncio.timeout(5):
                    while conversation_id in host.run_manager.run_tasks:
                        await asyncio.sleep(.01)
            assert sessions == ["", "native-glm"] and len(f.launches) == 1 and len(f.store.calls) == 2
            results = [event["data"] for event in socket.sent if event.get("type") == "command.result"
                       and event.get("command") == "user_message"]
            assert [result.get("official_account_verified") for result in results] == [True, None]
            assert "synthetic-verified" not in json.dumps(results)
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_acp_picker_filters_credential_shaped_fields_in_live_and_restarted_models(protected_acp, monkeypatch):
    f = protected_acp
    service = f.open()
    try:
        cid = await create(service)
        await f.save(service, cid, "private-value")
        spec = await service._setup_spec(cid)
        catalog = service._catalog(cid)
        f.store.calls.clear()
        f.store.deny_read = True
        fields = [
            "Authorization: Basic synthetic", "Bearer fixture", "access_token=short",
            "https://fake:synthetic@local.invalid", "https://local.invalid/model?%74oken=fake",
            "ghp_fixture", "model?sig=synthetic", "sk_fixture_only",
        ]

        class Peer:
            async def request(self, method, params):
                assert method == "session/new"
                return {
                    "models": {
                        "availableModels": [
                            {"modelId": "public", "name": "private-value", "description": "Bearer fixture"},
                            {"modelId": "safe:large", "name": "Large", "description": "Supports long context"},
                            *[{"modelId": value} for value in [*fields, "private-value"]],
                        ],
                        "currentModelId": "public",
                    },
                    "configOptions": [
                        {"category": "model", "currentValue": "public", "options": [
                            {"value": "other", "name": fields[0], "description": "echo private-value"},
                        ]},
                        {"category": "thought_level", "type": "select", "options": [
                            {"value": level} for level in ["low", *fields, "private-value"]
                        ]},
                    ],
                }

        await service._other_refresh(cid, Peer(), spec)
        public = [
            {"id": "public", "name": "public", "reasoning_efforts": ["low"]},
            {"id": "safe:large", "name": "Large", "reasoning_efforts": []},
            {"id": "other", "name": "other", "reasoning_efforts": []},
        ]
        live = [{**row, "description": "Supports long context" if row["id"] == "safe:large" else ""}
                for row in public]
        monkeypatch.setattr(routes_official_agents, "get_official_agents_service", lambda: service)
        app = FastAPI()
        app.include_router(routes_official_agents.router)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://fixture.test/api/official-agents/") as http:
            result = await http.get(cid)
            assert result.status_code == 200 and result.json()["connection"]["models"] == live
            stored = catalog.path.read_text()
            assert all(value not in result.text + stored for value in [*fields, "private-value"])
            assert "Supports long context" not in stored
            # An older file is not trusted simply because its owner still matches.
            payload = json.loads(stored)
            payload["models"] += [{"id": value} for value in fields]
            catalog.path.write_text(json.dumps(payload))
            assert catalog.read(spec["catalog_owner"]) == public
            assert not f.store.calls
            service = await f.restart(service)
            result = await http.get(cid)
            assert result.status_code == 200 and result.json()["connection"]["models"] == public
            assert not f.store.calls
    finally:
        await service.close()
