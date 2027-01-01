from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import shutil
import sys

import pytest

from backend.official_agents.claude_runtime import probe_claude, run_claude
from backend.official_agents.pi_runtime import probe_pi, run_pi
from backend.official_agents.transport import AgentProtocolError
from backend.tests.support.recovery_process import recovery_process_env


def executable(tmp_path, name, source):
    path = tmp_path / name
    path.write_text("#!" + sys.executable + "\n" + source)
    path.chmod(0o700)
    return str(path)


def spec_for(tmp_path, command, provider):
    return {"command": command, "args": [], "env": recovery_process_env(tmp_path),
        "cwd": str(tmp_path), "profile_path": str(tmp_path / "profile"), "provider": provider}


PI_PEER = r'''
import json,sys
def send(value): print(json.dumps(value),flush=True)
if "--extension" in sys.argv and "missing-hook" not in sys.argv[0]:
    send({"type":"extension_ui_request","method":"notify","message":"minicode.permission.ready"})
for line in sys.stdin:
    request=json.loads(line); kind=request["type"]
    data={}
    if kind=="get_available_models": data={"models":[{"provider":"fixture","id":"native","name":"Native Pi"}]}
    elif kind=="get_state": data={"model":{"provider":"fixture","id":"native"},"sessionFile":"/fixture/native-session.jsonl"}
    elif kind=="set_model": assert request["provider"]=="fixture" and request["modelId"]=="native"
    if "id" in request and kind!="extension_ui_response":
        send({"type":"response","id":request["id"],"command":kind,"success":True,"data":data})
    if kind=="prompt":
        assert request["message"]=="Inspect fixture"
        send({"type":"extension_ui_request","id":"permission-1","method":"confirm","title":"MiniCode tool approval",
              "message":json.dumps({"tool":"bash","input":{"command":"echo fixture"}})})
    elif kind=="extension_ui_response":
        assert request["id"]=="permission-1"
        if request.get("confirmed"):
            send({"type":"tool_execution_start","toolCallId":"tool-1","toolName":"bash","args":{"command":"echo fixture"}})
            send({"type":"tool_execution_end","toolCallId":"tool-1","result":{"content":[{"type":"text","text":"fixture"}]}})
        send({"type":"message_start","message":{"role":"assistant"}})
        send({"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"Pi reply"}})
        send({"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Pi reply"}],"usage":{"input":5,"output":2}}})
        send({"type":"agent_end"})
'''


@pytest.mark.asyncio
async def test_pi_native_rpc_probe_and_turn_use_approval_and_persist_session(tmp_path):
    spec = spec_for(tmp_path, executable(tmp_path, "pi-fixture", PI_PEER), "pi")
    probe = await probe_pi(spec)
    assert probe["auth"]["status"] == "unknown"
    assert probe["models"][0]["id"] == "fixture/native"
    events, approvals, saved = [], [], []
    async def emit(event): events.append(event)
    async def approve(name, args):
        approvals.append((name, args))
        return {"action": "approve"}
    async def save(value): saved.append(value)
    result = await run_pi(spec, prompt="Inspect fixture", model="fixture/native", session_id="", emit=emit, approve=approve, save_session=save)
    assert result["status"] == "completed"
    assert approvals == [("bash", {"command": "echo fixture"})]
    assert saved == ["/fixture/native-session.jsonl"]
    assert [event.type for event in events].count("agent_message.delta") == 1
    assert any(event.type == "tool_call" for event in events)
    assert any(event.type == "tool_result" for event in events)


@pytest.mark.asyncio
async def test_pi_permission_rejection_never_reports_tool_execution(tmp_path):
    spec = spec_for(tmp_path, executable(tmp_path, "pi-fixture", PI_PEER), "pi")
    events = []
    async def emit(event): events.append(event)
    async def deny(*_): return {"action": "reject"}
    async def save(_): pass
    await run_pi(spec, prompt="Inspect fixture", model="fixture/native", session_id="/fixture/previous.jsonl", emit=emit, approve=deny, save_session=save)
    assert not any(event.type == "tool_call" for event in events)
    assert any(event.type == "agent_message.delta" for event in events)


@pytest.mark.asyncio
async def test_pi_missing_permission_extension_fails_before_model_prompt(tmp_path):
    spec = spec_for(tmp_path, executable(tmp_path, "pi-missing-hook", PI_PEER), "pi")
    async def unused(*_): raise AssertionError("No effects should be emitted")
    with pytest.raises(AgentProtocolError, match="permission hook"):
        await run_pi(spec, prompt="must not run", model="fixture/native", session_id="", emit=unused, approve=unused, save_session=unused)


CLAUDE_PEER = r'''
import json,sys,uuid
def send(value): print(json.dumps(value),flush=True)
session="native-claude-session"
for line in sys.stdin:
    request=json.loads(line)
    if request.get("type")=="control_request":
        subtype=request["request"].get("subtype")
        result={}
        if subtype=="initialize":
            result={"commands":[],"models":[{"value":"native-model","displayName":"Native Claude","description":"Fixture","supportedEffortLevels":["high"]}],
                    "account":{"email":"sdk@example.test","tokenSource":"oauth","subscriptionType":"fixture"}}
        send({"type":"control_response","response":{"subtype":"success","request_id":request["request_id"],"response":result}})
    elif request.get("type")=="user":
        send({"type":"system","subtype":"init","session_id":session,"uuid":str(uuid.uuid4()),"tools":[],"mcp_servers":[],"model":"native-model","permissionMode":"default","apiKeySource":"none"})
        send({"type":"control_request","request_id":"tool-permission","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"echo fixture"},"tool_use_id":"native-tool"}})
    elif request.get("type")=="control_response" and request.get("response",{}).get("request_id")=="tool-permission":
        result=request["response"].get("response",{})
        if result.get("behavior")=="allow":
            send({"type":"assistant","session_id":session,"uuid":str(uuid.uuid4()),"message":{"id":"assistant-tool","type":"message","role":"assistant","content":[{"type":"tool_use","id":"native-tool","name":"Bash","input":{"command":"echo fixture"}}],"model":"native-model","stop_reason":"tool_use","stop_sequence":None,"usage":{"input_tokens":1,"output_tokens":1}}})
            send({"type":"user","session_id":session,"uuid":str(uuid.uuid4()),"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"native-tool","content":"fixture"}]}})
        send({"type":"assistant","session_id":session,"uuid":str(uuid.uuid4()),"message":{"id":"assistant-final","type":"message","role":"assistant","content":[{"type":"text","text":"Claude reply"}],"model":"native-model","stop_reason":"end_turn","stop_sequence":None,"usage":{"input_tokens":2,"output_tokens":2}}})
        send({"type":"result","subtype":"success","session_id":session,"uuid":str(uuid.uuid4()),"is_error":False,"result":"Claude reply","duration_ms":10,"duration_api_ms":10,"num_turns":1,"total_cost_usd":0,"usage":{"input_tokens":2,"output_tokens":2},"permission_denials":[]})
'''


def require_claude_sdk():
    if not shutil.which("node") or not (Path(__file__).parents[2] / "official_agents/node/node_modules/@anthropic-ai/claude-agent-sdk").exists():
        pytest.skip("Official Claude Agent SDK dependency is not installed")


@pytest.mark.asyncio
async def test_real_claude_sdk_probes_without_prompt_and_runs_native_permission_flow(tmp_path):
    require_claude_sdk()
    spec = spec_for(tmp_path, executable(tmp_path, "claude-fixture", CLAUDE_PEER), "claude")
    async with asyncio.timeout(20):
        probe = await probe_claude(spec)
        assert probe["auth"] == {"status": "signed_in", "label": "sdk@example.test"}
        assert probe["models"][0]["id"] == "native-model"
        approvals, events, sessions = [], [], []
        async def approve(name, args):
            approvals.append((name, args))
            return {"action": "approve"}
        async def emit(event): events.append(event)
        async def save(value): sessions.append(value)
        result = await run_claude(spec, prompt="Inspect fixture", model="native-model", session_id="", emit=emit, approve=approve, save_session=save)
    assert result["status"] == "completed"
    assert approvals == [("Bash", {"command": "echo fixture"})]
    assert sessions and set(sessions) == {"native-claude-session"}
    assert [event.type for event in events].count("agent_message.delta") == 1
    assert any(event.type == "tool_call" for event in events)
    assert any(event.type == "tool_result" for event in events)


@pytest.mark.asyncio
async def test_real_claude_sdk_denial_reaches_native_tool_owner(tmp_path):
    require_claude_sdk()
    spec = spec_for(tmp_path, executable(tmp_path, "claude-fixture", CLAUDE_PEER), "claude")
    events = []
    async def deny(*_): return {"action": "reject"}
    async def emit(event): events.append(event)
    async def save(_): pass
    async with asyncio.timeout(20):
        result = await run_claude(spec, prompt="Inspect fixture", model="native-model", session_id="prior-session", emit=emit, approve=deny, save_session=save)
    assert result["status"] == "completed"
    assert not any(event.type == "tool_call" for event in events)


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["pi", "claude"])
async def test_native_turn_cancellation_reaps_cli_and_retains_session_binding(tmp_path, provider):
    if provider == "claude": require_claude_sdk()
    source = PI_PEER if provider == "pi" else CLAUDE_PEER
    source = "import os\nopen('native.pid','w').write(str(os.getpid()))\n" + source
    spec = spec_for(tmp_path, executable(tmp_path, provider + "-waiting", source), provider)
    approvals = asyncio.Event()
    saved = []
    async def waiting(*_):
        approvals.set()
        await asyncio.Future()
    async def emit(_): pass
    async def save(value): saved.append(value)
    run = run_pi if provider == "pi" else run_claude
    task = asyncio.create_task(run(spec, prompt="Inspect fixture", model="fixture/native" if provider == "pi" else "native-model",
        session_id="", emit=emit, approve=waiting, save_session=save))
    await asyncio.wait_for(approvals.wait(), 10)
    pid = int((tmp_path / "native.pid").read_text())
    task.cancel()
    with pytest.raises(asyncio.CancelledError): await task
    assert saved  # Resume identity survives a stopped first turn.
    with pytest.raises(ProcessLookupError): os.kill(pid, 0)


@pytest.mark.asyncio
async def test_pi_eof_rejects_new_requests_and_retains_terminal_on_queue_overflow(tmp_path):
    from backend.official_agents.pi_runtime import PiClient
    spec = spec_for(tmp_path, executable(tmp_path, "pi-eof", 'import json\nprint(json.dumps({"type":"notice"}),flush=True)\nprint(json.dumps({"type":"notice"}),flush=True)\n'), "pi")
    async with PiClient(spec) as client:
        client.notifications = asyncio.Queue(maxsize=1)
        async with asyncio.timeout(5):
            while not client._eof: await asyncio.sleep(0.01)
        assert (await client.notifications.get())["type"] == "_closed"
        with pytest.raises(AgentProtocolError, match="not running"):
            await client.request("get_state", timeout=1)


@pytest.mark.asyncio
@pytest.mark.parametrize("permission_mode,native_mode", [("plan", "plan"), ("bypass", "bypassPermissions")])
async def test_claude_native_permission_mode_reaches_actual_sdk_cli(tmp_path, permission_mode, native_mode):
    require_claude_sdk()
    source = "import pathlib,sys\npathlib.Path('arguments.json').write_text(__import__('json').dumps(sys.argv))\n" + CLAUDE_PEER
    spec = spec_for(tmp_path, executable(tmp_path, "claude-mode", source), "claude")
    spec["permission_mode"] = permission_mode
    async def deny(*_): return {"action": "reject"}
    async def ignore(_): pass
    async with asyncio.timeout(20):
        await run_claude(spec, prompt="fixture", model="native-model", session_id="", emit=ignore, approve=deny, save_session=ignore)
    args = json.loads((tmp_path / "arguments.json").read_text())
    assert "--permission-mode=" + native_mode in args


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["pi", "pi_input", "claude"])
async def test_native_exit_during_pending_approval_cancels_host_waiter(tmp_path, provider):
    if provider == "claude": require_claude_sdk()
    source = CLAUDE_PEER if provider == "claude" else PI_PEER
    if provider == "pi_input": source = source.replace("MiniCode tool approval", "Native extension question")
    source = """import os,pathlib,threading,time
pathlib.Path('native.pid').write_text(str(os.getpid()))
def exit_after_host_waits():
    while not pathlib.Path('exit-native').exists(): time.sleep(.01)
    os._exit(17)
threading.Thread(target=exit_after_host_waits,daemon=True).start()
""" + source
    spec = spec_for(tmp_path, executable(tmp_path, provider + "-exiting", source), "claude" if provider == "claude" else "pi")
    cancelled = asyncio.Event()
    prompts = []
    async def waiting(name, _):
        prompts.append(name)
        (tmp_path / "exit-native").touch()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()
    async def ignore(_): pass
    run = run_claude if provider == "claude" else run_pi
    async with asyncio.timeout(10):
        with pytest.raises(AgentProtocolError, match="ended while awaiting"):
            await run(spec, prompt="Inspect fixture", model="native-model" if provider == "claude" else "fixture/native",
                session_id="", emit=ignore, approve=waiting, save_session=ignore)
    assert cancelled.is_set()
    assert prompts == ["Bash" if provider == "claude" else "ask_user" if provider == "pi_input" else "bash"]
    pid = int((tmp_path / "native.pid").read_text())
    with pytest.raises(ProcessLookupError): os.kill(pid, 0)


CLAUDE_THINKING_AND_RETRY_PEER = r'''
import json,sys,uuid
def send(value): print(json.dumps(value),flush=True)
session="native-claude-relay"
for line in sys.stdin:
    request=json.loads(line)
    if request.get("type")=="control_request":
        subtype=request["request"].get("subtype")
        result={}
        if subtype=="initialize":
            result={"commands":[],"models":[{"value":"native-model","displayName":"Native Claude","description":"Relay","supportedEffortLevels":["high"]}],
                    "account":{"tokenSource":"none","apiKeySource":"ANTHROPIC_AUTH_TOKEN"}}
        send({"type":"control_response","response":{"subtype":"success","request_id":request["request_id"],"response":result}})
    elif request.get("type")=="user":
        send({"type":"system","subtype":"api_retry","session_id":session,"uuid":str(uuid.uuid4()),"attempt":1,"max_retries":2,"retry_delay_ms":1500,"error_status":429,"error":"rate_limit"})
        send({"type":"assistant","session_id":session,"uuid":str(uuid.uuid4()),"message":{"id":"assistant-tool","type":"message","role":"assistant","content":[{"type":"tool_use","id":"ws-1","name":"WebSearch","input":{"query":"news"}}],"model":"native-model","stop_reason":"tool_use","stop_sequence":None,"usage":{"input_tokens":1,"output_tokens":1}}})
        send({"type":"user","session_id":session,"uuid":str(uuid.uuid4()),"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"ws-1","is_error":True,"content":"API Error: Request rejected (429) · Service Unavailable"}]}})
        send({"type":"stream_event","session_id":session,"uuid":str(uuid.uuid4()),"parent_tool_use_id":None,"event":{"type":"message_start","message":{"id":"assistant-dup","role":"assistant","content":[]}}})
        send({"type":"stream_event","session_id":session,"uuid":str(uuid.uuid4()),"parent_tool_use_id":None,"event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}})
        send({"type":"stream_event","session_id":session,"uuid":str(uuid.uuid4()),"parent_tool_use_id":None,"event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Thinking..."}}})
        send({"type":"stream_event","session_id":session,"uuid":str(uuid.uuid4()),"parent_tool_use_id":None,"event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello once"}}})
        send({"type":"stream_event","session_id":session,"uuid":str(uuid.uuid4()),"parent_tool_use_id":None,"event":{"type":"message_stop"}})
        send({"type":"assistant","session_id":session,"uuid":str(uuid.uuid4()),"message":{"id":"assistant-dup","type":"message","role":"assistant","content":[{"type":"text","text":"Hello once"}],"model":"native-model","stop_reason":"end_turn","stop_sequence":None,"usage":{"input_tokens":2,"output_tokens":2}}})
        send({"type":"result","subtype":"success","session_id":session,"uuid":str(uuid.uuid4()),"is_error":False,"result":"Hello once","duration_ms":10,"duration_api_ms":10,"num_turns":1,"total_cost_usd":0,"usage":{"input_tokens":2,"output_tokens":2},"permission_denials":[]})
'''


@pytest.mark.asyncio
async def test_claude_runtime_dedups_thinking_text_reports_retries_and_identifies_relay(tmp_path):
    require_claude_sdk()
    (tmp_path / ".claude").mkdir(parents=True, exist_ok=True)
    (tmp_path / ".claude" / "settings.json").write_text(json.dumps({
        "env": {"ANTHROPIC_BASE_URL": "https://relay.example.test/v1", "ANTHROPIC_AUTH_TOKEN": "sk-relay"}
    }))
    spec = spec_for(tmp_path, executable(tmp_path, "claude-relay-fixture", CLAUDE_THINKING_AND_RETRY_PEER), "claude")
    events = []
    async def deny(*_): return {"action": "reject"}
    async def emit(event): events.append(event)
    async def save(_): pass
    async with asyncio.timeout(20):
        probe = await probe_claude(spec)
        assert probe["auth"] == {"status": "signed_in", "type": "relay", "label": "本机中转 · relay.example.test"}
        result = await run_claude(spec, prompt="Inspect relay", model="native-model", session_id="", emit=emit, approve=deny, save_session=save)
    assert result["status"] == "completed"
    deltas = [ev.data["delta"] for ev in events if ev.type == "agent_message.delta"]
    assert deltas == ["Hello once"]
    progress_events = [ev.data for ev in events if ev.type == "agent.progress"]
    assert any(p.get("status_code") == 429 and p.get("provider_state") == "reconnecting" and p.get("retry_attempt") == 1 for p in progress_events)
    assert any("429" in p.get("error_message", "") and p.get("tool_name") == "WebSearch" for p in progress_events)
    tool_results = [ev.data for ev in events if ev.type == "tool_result"]
    assert tool_results and tool_results[0]["is_error"] is True and tool_results[0]["status"] == "failed"
    assert "429" in tool_results[0]["display_summary"]
