"""SDK hosts: real Node loading, bridge callbacks, isolation and cancellation."""
import asyncio
import json
import os
import shutil

import pytest

from backend.official_agents import sdk_runtime


pytestmark = pytest.mark.skipif(not shutil.which("node"), reason="Node runtime is required")


@pytest.mark.asyncio
async def test_cursor_official_sdk_probe_isolated_and_does_not_send_prompt(tmp_path):
    if not (sdk_runtime._BRIDGE.parent / "node_modules/@cursor/sdk").exists():
        pytest.skip("Run npm ci in backend/official_agents/node")
    spec = {"provider": "cursor", "command": "node", "cwd": str(tmp_path),
            "profile_path": str(tmp_path / "instance"), "env": dict(os.environ)}
    # A brand-new profile must not adopt the host CLI account or ambient key.
    spec["env"]["CURSOR_API_KEY"] = "must-not-use-this-key"
    result = await sdk_runtime.probe_cursor(spec)
    assert result == {"auth": {"status": "signed_out"}, "models": [], "version": "1.4.2"}
    assert not (tmp_path / "instance/cursor-sessions").exists()


def test_bridge_uses_packaged_electron_node_without_reinjecting_removed_env(monkeypatch, tmp_path):
    monkeypatch.setenv("META_API_KEY", "do-not-reinject")
    packaged = tmp_path / "MiniCode"
    packaged.write_text("#!/bin/sh\n", encoding="utf-8")
    packaged.chmod(0o755)
    spec = sdk_runtime._bridge_spec({"env": {"MINICODE_EDITOR_NODE": str(packaged), "PATH": "/bin"}})
    assert spec["command"] == str(packaged)
    assert spec["env"]["ELECTRON_RUN_AS_NODE"] == "1"
    assert "META_API_KEY" not in spec["env"]


@pytest.mark.asyncio
async def test_bridge_persists_native_session_and_round_trips_native_approval(tmp_path, monkeypatch):
    fixture = tmp_path / "bridge.mjs"
    fixture.write_text('''
import {createInterface} from 'node:readline';
const send = (method,params,id) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',method,params,...(id?{id}:{})})+'\\n');
createInterface({input:process.stdin}).on('line',line=>{
 const row=JSON.parse(line);
 if(row.method==='cancel') process.exit(0);
 if(row.method==='start') {
   if(row.params.session_id!=='previous-native') throw Error('resume lost');
   send('bridge/session',{id:'next-native'});
   send('bridge/event',{kind:'text_start',id:'answer'});
   send('bridge/event',{kind:'text_delta',id:'answer',text:'hello'});
   send('bridge/approve',{name:'write',id:'native-approval',args:{path:'a'}},'approval');
 } else if(row.id==='approval') {
   if(row.result.action!=='reject') throw Error('denial lost');
   send('bridge/event',{kind:'text_end',id:'answer',text:'hello'});
   send('bridge/done',{status:'completed'});
 }
});
''')
    monkeypatch.setattr(sdk_runtime, "_BRIDGE", fixture)
    events, sessions, approvals = [], [], []

    async def emit(event):
        events.append(event)

    async def save_session(session_id):
        sessions.append(session_id)

    async def approve(name, data):
        approvals.append((name, data))
        return {"action": "reject"}

    result = await sdk_runtime.run_muse(
        {"cwd": str(tmp_path), "env": dict(os.environ)}, prompt="hi", model="model",
        session_id="previous-native", emit=emit, approve=approve, save_session=save_session,
    )
    assert result["status"] == "completed"
    assert sessions == ["next-native"]
    assert approvals[0][1]["id"] == "native-approval"
    assert [event.type for event in events] == ["item.started", "agent_message.delta", "item.completed"]


@pytest.mark.asyncio
async def test_native_bridge_exit_cancels_pending_approval(tmp_path, monkeypatch):
    fixture = tmp_path / "bridge.mjs"
    marker = tmp_path / "approval-started"
    fixture.write_text('''
import {createInterface} from 'node:readline';
import {existsSync} from 'node:fs';
createInterface({input:process.stdin}).on('line',line=>{
 const row=JSON.parse(line);
 if(row.method==='start') {
   process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:'approval',method:'bridge/approve',params:{name:'write',args:{path:'a'}}})+'\\n');
   setInterval(()=>{if(existsSync(process.env.TEST_APPROVAL_STARTED)) process.exit(1);},5);
 }
});
''')
    monkeypatch.setattr(sdk_runtime, "_BRIDGE", fixture)
    cancelled = asyncio.Event()

    async def approve(_name, _data):
        marker.write_text("started")
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    with pytest.raises(sdk_runtime.AgentProtocolError, match="ended while awaiting a response"):
        await asyncio.wait_for(sdk_runtime.run_muse(
            {"cwd": str(tmp_path), "env": {**os.environ, "TEST_APPROVAL_STARTED": str(marker)}},
            prompt="hi", model="model", session_id="", approve=approve,
        ), timeout=3)
    assert cancelled.is_set()


@pytest.mark.asyncio
@pytest.mark.skipif(os.name == "nt", reason="POSIX detached-process regression")
async def test_cancel_kills_detached_sdk_descendants(tmp_path, monkeypatch):
    fixture = tmp_path / "bridge.mjs"
    marker = tmp_path / "child.json"
    fixture.write_text('''
import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{detached:true,stdio:'ignore'});
writeFileSync(process.argv[2] || process.env.TEST_CHILD_MARKER,JSON.stringify({pid:child.pid}));
process.on('SIGTERM',()=>{});
createInterface({input:process.stdin}).on('line',()=>{});
setInterval(()=>{},1000);
''')
    monkeypatch.setattr(sdk_runtime, "_BRIDGE", fixture)
    task = asyncio.create_task(sdk_runtime.run_muse({"cwd": str(tmp_path), "env": {**os.environ, "TEST_CHILD_MARKER": str(marker)}},
                                                  prompt="hi", model="model", session_id=""))
    for _ in range(100):
        if marker.exists():
            break
        await asyncio.sleep(0.02)
    assert marker.exists()
    pid = json.loads(marker.read_text())["pid"]
    try:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 10)
        for _ in range(50):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
            await asyncio.sleep(0.02)
        else:
            pytest.fail("SDK detached child survived cancellation")
    finally:
        try:
            os.kill(pid, 9)
        except ProcessLookupError:
            pass
