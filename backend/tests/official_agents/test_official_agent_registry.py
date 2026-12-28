from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import hashlib
import io
import json
import os
from pathlib import Path
import signal
import sys
import tarfile
import zipfile

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import pytest

from backend.services.official_agent_registry import OfficialAgentRegistry, extract_archive, parse_catalog
from backend.services.official_agents_service import OfficialAgentError, OfficialAgentsService


def archive_bytes(files=None):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w:gz") as archive:
        for name, content in (files or {"agent": b"#!/bin/sh\nexit 0\n"}).items():
            entry = tarfile.TarInfo(name)
            entry.mode = 0o755
            entry.size = len(content)
            archive.addfile(entry, io.BytesIO(content))
    return data.getvalue()


def agent(distribution, agent_id="fixture"):
    return {"id": agent_id, "name": "Fixture agent", "version": "1.2.3", "description": "Fixture description", "distribution": distribution}


def binary_entry(data):
    return {"archive": "https://assets.example.test/agent.tar.gz", "cmd": "./agent", "sha256": hashlib.sha256(data).hexdigest(),
        "args": ["acp"], "env": {"FIXTURE_AGENT_MODE": "catalog"}}


def registry_for(tmp_path, rows, data=b"", **options):
    calls = []
    def handler(request):
        calls.append(str(request.url))
        if request.url.path.endswith("registry.json"):
            return httpx.Response(200, json={"version": "1.0.0", "agents": rows})
        return httpx.Response(200, content=data)
    def factory(url, **kwargs):
        return httpx.AsyncClient(transport=httpx.MockTransport(handler), **kwargs)
    return OfficialAgentRegistry(tmp_path, http_factory=factory, target_platform="darwin-aarch64", **options), calls


@pytest.mark.asyncio
async def test_catalog_search_platform_fallback_pin_validation_and_cache(tmp_path):
    data = archive_bytes()
    rows = [agent({"binary": {"darwin-aarch64": binary_entry(data)}}),
        agent({"npx": {"package": "@fixture/agent@latest"}}, "unfixed"),
        agent({"binary": {"linux-x86_64": binary_entry(data)}}, "linux"),
        agent({"binary": {"darwin-aarch64": {"archive": "https://fixture.test/archive", "cmd": "./agent"}}}, "unverified"),
        agent({"npx": {"package": "@fixture/agent@1.2.3"}}, "npm"),
        agent({"uvx": {"package": "fixture==1.2.3"}}, "uv")]
    registry, calls = registry_for(tmp_path, rows, which=lambda name: None)
    result = await registry.search()
    found = {a["id"]: a for a in result["agents"]}
    assert found["fixture"]["available"]
    assert not found["linux"]["available"]
    assert found["unverified"]["available"]
    assert found["unverified"]["distribution"] == "binary"
    assert "npm" in found["npm"]["unavailable_reason"]
    assert "uv" in found["uv"]["unavailable_reason"]
    assert not found["unfixed"]["available"]
    assert (await registry.search("FIXTURE DESCRIPTION"))["agents"]
    assert len(calls) == 1
    registry.which = lambda name: "/fixture/" + name
    assert registry.distribution(parse_catalog({"agents": [rows[-2]]})[0])[0] == "npx"
    fallback = agent({"binary": {"windows-x86_64": binary_entry(data)}})
    registry.platform = "windows-aarch64"
    assert registry.distribution(parse_catalog({"agents": [fallback]})[0])[0] == "binary"


@pytest.mark.asyncio
async def test_verified_binary_install_publishes_connection_only_after_success_and_rest_is_static(tmp_path, monkeypatch):
    data = archive_bytes()
    registry, _ = registry_for(tmp_path, [agent({"binary": {"darwin-aarch64": binary_entry(data)}})], data)
    service = OfficialAgentsService(state_dir=tmp_path)
    service._registry = registry
    from backend.api import routes_official_agents
    monkeypatch.setattr(routes_official_agents, "get_official_agents_service", lambda: service)
    app = FastAPI()
    app.include_router(routes_official_agents.router)
    with TestClient(app) as http:
        response = http.get("/api/official-agents/registry?query=fixture")
        assert response.status_code == 200
        assert response.json()["agents"][0]["id"] == "fixture"
        result = http.post("/api/official-agents/registry/fixture/install")
        assert result.status_code == 200, result.text
        connection = result.json()["connection"]
        assert not connection["can_run"]
        assert connection["provider"] == "acp"
        assert connection["arguments"] == ["acp"]
        assert "env" not in connection
        spec = service.connection_launch_spec(connection["id"])
        assert spec["env"]["FIXTURE_AGENT_MODE"] == "catalog"
        assert Path(spec["command"]).read_bytes() == b"#!/bin/sh\nexit 0\n"
        assert Path(spec["command"]).is_relative_to(registry.root)
        assert not list(registry.root.glob("catalog-*"))
        assert http.post("/api/official-agents", json={"provider": "acp", "registry_install": "a" * 32}).status_code == 422
    # Detaching the binary must drop the registry-owned launch environment.
    await service.update(connection["id"], {"binary_path": sys.executable})
    assert "registry_install" not in service.get_connection_config(connection["id"])
    assert "FIXTURE_AGENT_MODE" not in service.connection_launch_spec(connection["id"])["env"]
    await service.close()


@pytest.mark.asyncio
async def test_bad_hash_and_archive_preserve_previous_install_and_config(tmp_path):
    data = archive_bytes()
    registry, _ = registry_for(tmp_path, [agent({"binary": {"darwin-aarch64": binary_entry(data)}})], data)
    service = OfficialAgentsService(state_dir=tmp_path)
    service._registry = registry
    original = (await registry.install("fixture", service))["connection"]
    before = service.config_path.read_bytes()
    bad, _ = registry_for(tmp_path, [agent({"binary": {"darwin-aarch64": binary_entry(data)}})], b"tampered")
    with pytest.raises(OfficialAgentError, match="SHA-256"):
        await bad.install("fixture", service)
    assert service.config_path.read_bytes() == before
    assert Path(original["binary_path"]).exists()
    assert len(list((registry.root / "installs").iterdir())) == 1
    unsafe = archive_bytes({"../escaped": b"bad"})
    bad, _ = registry_for(tmp_path, [agent({"binary": {"darwin-aarch64": binary_entry(unsafe)}})], unsafe)
    with pytest.raises(OfficialAgentError, match="未添加连接"):
        await bad.install("fixture", service)
    assert service.config_path.read_bytes() == before
    assert not (registry.root / "escaped").exists()
    assert len(list((registry.root / "receipts").iterdir())) == 1
    await service.close()


@pytest.mark.parametrize("name", ["../escape", "/absolute", "C:/windows", "directory\\escape"])
def test_archive_paths_cannot_escape_installation(tmp_path, name):
    path = tmp_path / "archive"
    path.write_bytes(archive_bytes({name: b"bad"}))
    with pytest.raises(ValueError): extract_archive(path, tmp_path / "out")


def test_archive_symlinks_and_special_files_rejected(tmp_path):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w") as archive:
        entry = tarfile.TarInfo("link")
        entry.type = tarfile.SYMTYPE
        entry.linkname = "../../outside"
        archive.addfile(entry)
    path = tmp_path / "archive"
    path.write_bytes(data.getvalue())
    with pytest.raises(ValueError): extract_archive(path, tmp_path / "out")
    with zipfile.ZipFile(path, "w") as archive:
        entry = zipfile.ZipInfo("link")
        entry.external_attr = 0o120777 << 16
        archive.writestr(entry, "../../outside")
    with pytest.raises(ValueError): extract_archive(path, tmp_path / "out")


def fixture_manager(tmp_path, name, body):
    path = tmp_path / name
    path.write_text(f"#!{sys.executable}\n" + body)
    path.chmod(0o755)
    return str(path)


@pytest.mark.asyncio
@pytest.mark.skipif(os.name == "nt", reason="fixture executable uses a POSIX shebang")
async def test_exact_npm_install_is_managed_and_real_manifest_selects_executable(tmp_path):
    npm = fixture_manager(tmp_path, "npm", '''import json,os,pathlib,sys
assert sys.argv[1:] == ['install','--global','--no-audit','--no-fund','@fixture/agent@1.2.3']
prefix=pathlib.Path(os.environ['npm_config_prefix'])
assert 'official-agent-registry' in str(prefix)
pkg=prefix/'lib/node_modules/@fixture/agent'; pkg.mkdir(parents=True)
(pkg/'package.json').write_text(json.dumps({'name':'@fixture/agent','version':'1.2.3','bin':{'fixture-real':'cli.js'}}))
(pkg/'cli.js').write_text('#!/usr/bin/env node\\n'); (pkg/'cli.js').chmod(0o755)
(prefix/'bin').mkdir(); (prefix/'bin/fixture-real').symlink_to(pkg/'cli.js')
''')
    registry, _ = registry_for(tmp_path, [agent({"npx": {"package": "@fixture/agent@1.2.3", "args": ["--acp"]}})], which=lambda name: npm if name == "npm" else None)
    service = OfficialAgentsService(state_dir=tmp_path)
    service._registry = registry
    result = (await registry.install("fixture", service))["connection"]
    assert result["binary_path"].endswith("npm/bin/fixture-real")
    assert result["arguments"] == ["--acp"]
    assert len(list((registry.root / "receipts").iterdir())) == 1
    await service.close()


@pytest.mark.asyncio
@pytest.mark.skipif(os.name == "nt", reason="fixture executable uses a POSIX shebang")
async def test_uv_install_converts_exact_pin_and_verifies_tool_version(tmp_path):
    uv = fixture_manager(tmp_path, "uv", '''import os,pathlib,sys
root=pathlib.Path(os.environ['UV_TOOL_DIR']); bins=pathlib.Path(os.environ['UV_TOOL_BIN_DIR'])
assert root.parent.name and bins == root/'bin'
if sys.argv[1:] == ['tool','list']: print('fixture-agent v1.2.3')
else:
 assert sys.argv[1:] == ['tool','install','--force','fixture-agent==1.2.3']
 bins.mkdir(); p=bins/'fixture-agent'; p.write_text('#!/bin/sh\\n'); p.chmod(0o755)
''')
    registry, _ = registry_for(tmp_path, [agent({"uvx": {"package": "fixture-agent@1.2.3"}})], which=lambda name: uv if name == "uv" else None)
    service = OfficialAgentsService(state_dir=tmp_path)
    service._registry = registry
    result = (await registry.install("fixture", service))["connection"]
    assert result["binary_path"].endswith("python/bin/fixture-agent")
    await service.close()


@pytest.mark.asyncio
@pytest.mark.skipif(os.name == "nt", reason="fixture executable uses a POSIX shebang")
async def test_cancel_reaps_installer_and_never_publishes_partial_connection(tmp_path):
    pid_file = tmp_path / "installer.pid"
    npm = fixture_manager(tmp_path, "npm", f'''import os,pathlib,time
pathlib.Path({str(pid_file)!r}).write_text(str(os.getpid()))
time.sleep(60)
''')
    registry, _ = registry_for(tmp_path, [agent({"npx": {"package": "fixture@1.2.3"}})], which=lambda name: npm)
    service = OfficialAgentsService(state_dir=tmp_path)
    service._registry = registry
    task = asyncio.create_task(registry.install("fixture", service))
    async with asyncio.timeout(5):
        while not pid_file.exists(): await asyncio.sleep(0.01)
    pid = int(pid_file.read_text())
    await registry.close()
    assert task.cancelled()
    with pytest.raises(ProcessLookupError): os.kill(pid, 0)
    assert service.list_connections()["connections"] == []
    assert not list((registry.root / "installs").iterdir())
    assert not (registry.root / "receipts").exists()
    await service.close()


@pytest.mark.asyncio
@pytest.mark.skipif(os.name == "nt", reason="fixture executable uses a POSIX shebang")
async def test_installed_agent_refresh_uses_real_acp_initialize_without_login_or_prompt(tmp_path):
    source = f"#!{sys.executable}\n" + '''import json,os,sys
assert os.environ['FIXTURE_AGENT_MODE']=='catalog'
assert sys.argv[1:]==['acp']
for line in sys.stdin:
 value=json.loads(line); method=value['method']
 if method=='initialize': result={'protocolVersion':1,'agentInfo':{'name':'fixture','version':'1.2.3'},'authMethods':[{'id':'native-oauth','name':'Native OAuth'}]}
 elif method=='session/new': result={'sessionId':'probe','models':{'availableModels':[{'modelId':'real-catalog-model','name':'Native model'}]}}
 else: raise AssertionError('No login or prompt is permitted during refresh')
 print(json.dumps({'jsonrpc':'2.0','id':value['id'],'result':result}),flush=True)
'''
    data = archive_bytes({"agent": source.encode()})
    registry, _ = registry_for(tmp_path, [agent({"binary": {"darwin-aarch64": binary_entry(data)}})], data)
    service = OfficialAgentsService(state_dir=tmp_path)
    service._registry = registry
    connection = (await registry.install("fixture", service))["connection"]
    await service.start(connection["id"], "refresh")
    await service._tasks[connection["id"]]
    result = service.get_connection(connection["id"])["connection"]
    assert result["operation"]["status"] == "completed", result
    assert result["runtime"]["version"] == "1.2.3"
    assert result["auth"]["methods"][0]["id"] == "native-oauth"
    assert result["models"][0]["id"] == "real-catalog-model"
    assert result["can_run"]
    await service.close()


@pytest.mark.asyncio
async def test_official_registry_binary_without_publisher_hash_installs_and_records_computed_digest(tmp_path):
    data = archive_bytes()
    entry = binary_entry(data)
    entry.pop("sha256")
    registry, calls = registry_for(tmp_path, [agent({"binary": {"darwin-aarch64": entry}})], data)
    service = OfficialAgentsService(state_dir=tmp_path)
    service._registry = registry
    result = (await registry.install("fixture", service))["connection"]
    receipt = json.loads((registry.root / "receipts" / (result["registry_install"] + ".json")).read_text())
    assert receipt["source"] == entry["archive"]
    assert receipt["sha256"] is None
    assert receipt["computed_sha256"] == hashlib.sha256(data).hexdigest()
    assert Path(result["binary_path"]).read_bytes() == b"#!/bin/sh\nexit 0\n"
    assert all(url.startswith("https://") for url in calls)
    assert service.connection_launch_spec(result["id"])["env"]["FIXTURE_AGENT_MODE"] == "catalog"
    await service.close()
