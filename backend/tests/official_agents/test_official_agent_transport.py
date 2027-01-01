from __future__ import annotations

import asyncio
import json
from pathlib import Path
import sys

import pytest

from backend.official_agents.transport import AgentProtocolError, JsonRpcClient, open_official_agent
from backend.official_agents.codex_runtime import run_codex
from backend.official_agents.acp_runtime import run_acp
from backend.tests.support.recovery_process import recovery_process_env


def peer(tmp_path, body, provider="codex"):
    path = tmp_path / "peer.py"
    path.write_text("import sys,json,os,time\n" + body)
    return {"command": sys.executable, "args": ["-u", str(path)], "cwd": str(tmp_path),
            "provider": provider, "env": recovery_process_env(tmp_path)}


@pytest.mark.asyncio
async def test_rpc_environment_request_error_eof_and_cleanup(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "must-not-leak")
    spec = peer(tmp_path, '''
for line in sys.stdin:
 q=json.loads(line)
 if q['method']=='exit': break
 if q['method']=='paths':
  import tempfile
  out={'result': [os.path.expanduser("~"), tempfile.gettempdir(), os.getenv("XDG_CACHE_HOME")]}
 elif q['method']=='reject': out={'error':{'code':403,'message':'permission denied'}}
 else: out={'result': {'api_key_present': 'OPENAI_API_KEY' in os.environ}}
 print(json.dumps({'jsonrpc':'2.0','id':q['id'],**out}),flush=True)
''')
    async with JsonRpcClient(spec) as client:
        assert await client.request("env") == {"api_key_present": False}
        home, temp, cache = await client.request("paths")
        assert all(Path(path).resolve().is_relative_to(tmp_path.resolve()) for path in (home, temp, cache))
        with pytest.raises(AgentProtocolError, match="permission denied") as error:
            await client.request("reject")
        assert error.value.code == 403
        with pytest.raises(AgentProtocolError, match="exited"):
            await client.request("exit")
        with pytest.raises(AgentProtocolError, match="not running"):
            await client.request("after-exit")
    assert client.process.returncode is not None
    assert all(t.done() for t in client._tasks)


@pytest.mark.asyncio
async def test_timeout_discards_late_response_without_poisoning_next_request(tmp_path):
    spec = peer(tmp_path, '''
for line in sys.stdin:
 q=json.loads(line)
 if q['method']=='slow':time.sleep(.08)
 print(json.dumps({'id':q['id'],'result':{'method':q['method']}}),flush=True)
''')
    async with JsonRpcClient(spec) as client:
        with pytest.raises(TimeoutError):
            await client.request("slow", timeout=.01)
        assert await client.request("next") == {"method": "next"}
        assert client._pending == {}


@pytest.mark.asyncio
async def test_codex_native_thread_resume_stream_and_approval(tmp_path):
    spec = peer(tmp_path, '''
def send(**v):print(json.dumps(v),flush=True)
for line in sys.stdin:
 q=json.loads(line); m=q.get('method');p=q.get('params',{})
 if m=='initialize':send(id=q['id'],result={'userAgent':'codex/fixture'})
 elif m=='thread/resume':
  assert p['threadId']=='saved-thread';send(id=q['id'],result={'thread':{'id':'saved-thread'}})
 elif m=='turn/start':
  assert p['input'][0]['text']=='hello'
  send(id=q['id'],result={'turn':{'id':'turn-1'}})
  send(method='item/started',params={'item':{'id':'a','type':'agentMessage'}})
  send(method='item/agentMessage/delta',params={'itemId':'a','delta':'Hello'})
  send(id='approval',method='item/commandExecution/requestApproval',params={'command':'pwd','cwd':os.getcwd()})
 elif q.get('id')=='approval':
  assert q['result']['decision']=='decline'
  send(method='item/completed',params={'item':{'id':'a','type':'agentMessage','text':'Hello'}})
  send(method='turn/completed',params={'turn':{'id':'turn-1','status':'completed'}})
''')
    events, saved, approvals = [], [], []
    async def emit(e): events.append(e)
    async def approve(name,args):
        approvals.append((name,args));return {"action":"reject"}
    async def save(value): saved.append(value)
    result = await run_codex(spec,prompt="hello",model="official",session_id="saved-thread",emit=emit,approve=approve,save_session=save)
    assert result["status"] == "completed"
    assert saved == ["saved-thread"]
    assert approvals[0][0] == "shell"
    assert [e.data["delta"] for e in events if e.type == "agent_message.delta"] == ["Hello"]
    assert events[-1].data["item"]["text"] == "Hello"


@pytest.mark.asyncio
async def test_acp_model_native_permission_and_final_notifications_are_drained(tmp_path):
    spec = peer(tmp_path, '''
def send(**v):print(json.dumps(v),flush=True)
for line in sys.stdin:
 q=json.loads(line);m=q.get('method');p=q.get('params',{})
 if m=='initialize':send(id=q['id'],result={'protocolVersion':1,'agentCapabilities':{'loadSession':True}})
 elif m=='session/new':send(id=q['id'],result={'sessionId':'acp-1','models':{'currentModelId':'old'}})
 elif m=='session/set_model':
  assert p['modelId']=='chosen';send(id=q['id'],result={})
 elif m=='session/prompt':
  prompt_id=q['id']
  send(id='approval',method='session/request_permission',params={'sessionId':'acp-1','toolCall':{'title':'Edit'},'options':[{'optionId':'yes','kind':'allow_once'}]})
 elif q.get('id')=='approval':
  assert q['result']['outcome']['optionId']=='yes'
  send(method='session/update',params={'sessionId':'acp-1','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'result'}}})
  send(id=prompt_id,result={'stopReason':'end_turn'})
''', "acp")
    events, saved = [], []
    async def emit(e):events.append(e)
    async def approve(*_):return {"action":"approve"}
    async def save(value):saved.append(value)
    result = await asyncio.wait_for(run_acp(spec,prompt="hello",model="chosen",session_id="",emit=emit,approve=approve,save_session=save),5)
    assert result["status"] == "completed"
    assert saved == ["acp-1"]
    assert events[-1].data["item"]["text"] == "result"


@pytest.mark.asyncio
@pytest.mark.parametrize("malformed", [False, True])
async def test_acp_approval_never_maps_a_single_decision_to_a_permanent_permission(tmp_path, malformed):
    once = {"optionId": "yes", "kind": "allow_once"}
    always = {"optionId": "forever", "kind": "allow_always"}
    no = {"optionId": "no", "kind": "reject_once"}
    never = {"optionId": "never", "kind": "reject_always"}
    cases = [
        ({"action": "approve"}, [always, once], "yes"),
        ({"action": "reject"}, [never, no], "no"),
        ({"action": "approve_once"}, [always], None),
        ({"action": "approve", "remember_for_session": True}, [always], None),
        ({"action": "reject"}, [never], None),
        ({"action": "cancel"}, [no, once], None),
        ({"action": "approve"}, [once, {**always, "optionId": "yes"}], None),
        ({"action": "approve"}, [once, {**once, "optionId": "also"}], None),
        ({"action": "allow"}, [once], "yes"),
    ]
    if malformed:
        cases = [({"action": "approve"}, [{"kind": "allow_once"}], None)]
    spec = peer(tmp_path, f"options = {[case[1] for case in cases]!r}\n" + """
def send(**data):
    print(json.dumps(data), flush=True)
def ask(index):
    send(id='request-' + str(index), method='session/request_permission',
         params={'sessionId':'active', 'toolCall':{'title':'Sample'}, 'options':options[index]})
for line in sys.stdin:
    msg=json.loads(line)
    if msg.get('method')=='initialize':
        send(id=msg['id'],result={'protocolVersion':1,'agentCapabilities':{}})
    elif msg.get('method')=='session/new':
        send(id=msg['id'],result={'sessionId':'active'})
    elif msg.get('method')=='session/prompt':
        prompt=msg['id']
        ask(0)
    elif str(msg.get('id')).startswith('request-'):
        with open('outcomes.jsonl','a') as file:
            print(json.dumps(msg['result']['outcome']),file=file)
        index=int(msg['id'].split('-')[1])+1
        if index<len(options): ask(index)
        else: send(id=prompt,result={'stopReason':'end_turn'})
""", "acp")
    seen = []

    async def approve(title, fields):
        action, options, _ = cases[len(seen)]
        assert title == "Sample" and fields["options"] == options
        seen.append(title)
        return action

    async def ignore(*_):
        pass

    result = await asyncio.wait_for(run_acp(spec, prompt="fixture", model="", session_id="",
        emit=ignore, approve=approve, save_session=ignore), 5)
    assert result["status"] == "completed" and len(seen) == len(cases)
    assert [json.loads(line) for line in (tmp_path / "outcomes.jsonl").read_text().splitlines()] == [
        {"outcome": "selected", "optionId": option} if option else {"outcome": "cancelled"}
        for _, _, option in cases
    ]


@pytest.mark.asyncio
async def test_acp_approval_cancels_requests_for_missing_or_unrelated_sessions_without_prompting(tmp_path):
    spec = peer(tmp_path, """
def send(**data):
    print(json.dumps(data), flush=True)
for line in sys.stdin:
    msg=json.loads(line)
    if msg.get('method')=='initialize':
        send(id=msg['id'],result={'protocolVersion':1,'agentCapabilities':{'loadSession':True}})
    elif msg.get('method')=='session/load':
        assert msg['params']['sessionId']=='active'
        send(id=msg['id'],result={})
    elif msg.get('method')=='session/prompt':
        prompt=msg['id']
        for name,session in [('missing',{}),('other',{'sessionId':'other'}),('current',{'sessionId':'active'})]:
            send(id=name,method='session/request_permission',params={**session,'toolCall':{'title':name},
                 'options':[{'optionId':'once','kind':'allow_once'}]})
    elif msg.get('id') in ('missing','other','current'):
        with open('outcomes.jsonl','a') as file:
            print(json.dumps([msg['id'],msg['result']['outcome']]),file=file)
        if msg['id']=='current':
            send(id=prompt,result={'stopReason':'end_turn'})
""", "acp")
    seen = []

    async def approve(title, _fields):
        seen.append(title)
        return {"action": "approve"}

    async def ignore(*_):
        pass

    result = await asyncio.wait_for(run_acp(spec, prompt="fixture", model="", session_id="active",
        emit=ignore, approve=approve, save_session=ignore), 5)
    assert result["status"] == "completed" and seen == ["current"]
    assert [json.loads(line) for line in (tmp_path / "outcomes.jsonl").read_text().splitlines()] == [
        ["missing", {"outcome": "cancelled"}], ["other", {"outcome": "cancelled"}],
        ["current", {"outcome": "selected", "optionId": "once"}],
    ]


@pytest.mark.asyncio
async def test_cancelling_codex_turn_sends_interrupt_and_terminates_process(tmp_path):
    interrupt = tmp_path / "interrupt"
    spec = peer(tmp_path, f'''
def send(**v):print(json.dumps(v),flush=True)
for line in sys.stdin:
 q=json.loads(line);m=q.get('method')
 if m=='initialize':send(id=q['id'],result={{}})
 elif m=='thread/start':send(id=q['id'],result={{'thread':{{'id':'t'}}}})
 elif m=='turn/start':send(id=q['id'],result={{'turn':{{'id':'r'}}}})
 elif m=='turn/interrupt':
  open({str(interrupt)!r},'w').write('interrupted');send(id=q['id'],result={{}})
''')
    ready = asyncio.Event()
    async def emit(_):pass
    async def approve(*_):return {"action":"reject"}
    async def save(_):ready.set()
    task = asyncio.create_task(run_codex(spec,prompt="hello",model="",session_id="",emit=emit,approve=approve,save_session=save))
    await ready.wait()
    # Wait for turn/start (a process round-trip), not for model output.
    await asyncio.sleep(.1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):await task
    assert interrupt.read_text() == "interrupted"

@pytest.mark.asyncio
@pytest.mark.parametrize("state", [
    "model", "legacy", "effort", "reset-by-mode", "mode", "legacy-mode", "other-session",
    "new-session-id", "missing-id", "matched", "omitted",
])
async def test_acp_checks_explicit_runtime_state_before_saving_or_sending(tmp_path, state):
    spec = peer(tmp_path, f"state = {state!r}\n" + """
def model(value):
    return {'category':'model','id':'opaque-model','currentValue':value}
def effort(value):
    return {'category':'thought_level','type':'select','id':'reason','currentValue':value,
            'options':[{'value':'deep'}]}
def mode(value):
    return {'category':'mode','id':'policy','currentValue':value,'options':[{'value':'plan'}]}
for line in sys.stdin:
    msg=json.loads(line)
    method=msg.get('method')
    result={}
    if method=='initialize':
        result={'protocolVersion':1,'agentCapabilities':{'loadSession':True}}
    elif method in ('session/new','session/load'):
        result={'sessionId':'native','configOptions':[model('initial')]}
        if state=='other-session': result['sessionId']='other'
        if state=='missing-id': result['sessionId']=''
        if state=='legacy-mode':
            result={'sessionId':'native','models':{'currentModelId':'selected'},
                    'modes':{'availableModes':[{'id':'plan'}]}}
        if state=='legacy': result={'sessionId':'native','models':{'currentModelId':'initial'}}
    elif method=='session/set_model':
        assert msg['params']['modelId']=='selected'
        result={'models':{'currentModelId':'initial'}}
    elif method=='session/set_mode':
        result={'modes':{'currentModeId':'default'}}
    elif method=='session/set_config_option' and state!='omitted':
        key=msg['params']['configId']
        assert msg['params']['value']=={'opaque-model':'selected','reason':'deep','policy':'plan'}[key]
        chosen='other' if state=='model' or (state=='reset-by-mode' and key=='policy') else 'selected'
        reasoning='low' if key=='opaque-model' or state=='effort' else 'deep'
        policy='plan' if key=='policy' and state!='mode' else 'default'
        result={'configOptions':[model(chosen),effort(reasoning),mode(policy)]}
        if state=='new-session-id': result['sessionId']='other'
    elif method=='session/prompt':
        with open('delivery.json','w') as file:
            json.dump(msg['params'],file)
        result={'stopReason':'end_turn'}
    if 'id' in msg:
        print(json.dumps({'id':msg['id'],'result':result}),flush=True)
""", "acp")
    if state in {"effort", "reset-by-mode", "mode", "matched"}:
        spec.update(reasoning_effort="deep", permission_mode="plan")
    if state == "legacy-mode":
        spec["permission_mode"] = "plan"
    saved = []

    async def save(value):
        saved.append(value)

    async def ignore(*_):
        pass

    task = run_acp(spec, prompt="synthetic", model="selected", session_id="native" if state == "other-session" else "",
        emit=ignore, approve=ignore, save_session=save)
    delivery = tmp_path / "delivery.json"
    if state in {"matched", "omitted"}:
        result = await asyncio.wait_for(task, 5)
        assert result["status"] == "completed" and saved == ["native"]
        assert json.loads(delivery.read_text()) == {
            "sessionId": "native", "prompt": [{"type": "text", "text": "synthetic"}],
        }
    else:
        with pytest.raises(AgentProtocolError, match="ACP"):
            await asyncio.wait_for(task, 5)
        assert not delivery.exists() and saved == []


@pytest.mark.asyncio
async def test_kiro_v3_uses_advertised_config_model_and_disables_autopilot(tmp_path):
    spec = peer(tmp_path, '''
def send(**v):print(json.dumps(v),flush=True)
seen=set()
for line in sys.stdin:
 q=json.loads(line);m=q.get('method');p=q.get('params',{})
 if m=='initialize':send(id=q['id'],result={'protocolVersion':1})
 elif m=='session/new':send(id=q['id'],result={'sessionId':'kiro-1','configOptions':[{'id':'model','type':'select','currentValue':'auto'}]})
 elif m=='session/set_config_option':
  assert (p['configId'],p['value']) in [('model','selected'),('autopilot','off')]
  seen.add(p['configId']);send(id=q['id'],result={})
 elif m=='session/prompt':
  assert seen=={'model','autopilot'}
  send(id=q['id'],result={'stopReason':'end_turn'})
 else:send(id=q['id'],error={'code':-32601,'message':'unexpected '+str(m)})
''', 'kiro')
    async def emit(_):pass
    async def approve(*_):return {'action':'reject'}
    async def save(_):pass
    result=await run_acp(spec,prompt='hello',model='selected',session_id='',emit=emit,approve=approve,save_session=save)
    assert result['status']=='completed'


@pytest.mark.asyncio
async def test_acp_auth_required_reapplies_selected_method_and_plan_legacy_fallback(tmp_path):
    spec = peer(tmp_path, '''
authed=False;mode='default'
def send(**v):print(json.dumps(v),flush=True)
for line in sys.stdin:
 q=json.loads(line);m=q.get('method');p=q.get('params',{})
 if m=='initialize':send(id=q['id'],result={'protocolVersion':1,'agentCapabilities':{},'authMethods':[{'id':'first'},{'id':'selected'}]})
 elif m=='authenticate':
  assert p['methodId']=='selected';authed=True;send(id=q['id'],result={})
 elif m=='session/new':
  if not authed:send(id=q['id'],error={'code':-32000,'message':'Auth required'})
  else:send(id=q['id'],result={'sessionId':'fixture','modes':{'availableModes':[{'id':'default'},{'id':'plan'}]},'configOptions':[{'id':'permission_mode','category':'mode','options':[{'value':'default'}]}]})
 elif m=='session/set_mode':mode=p['modeId'];send(id=q['id'],result={})
 elif m=='session/prompt':
  assert mode=='plan';send(id=q['id'],result={'stopReason':'end_turn'})
''', provider='acp')
    spec.update(permission_mode='plan', auth_method_id='selected')
    async def ignore(*_): pass
    result = await run_acp(spec,prompt='fixture',model='',session_id='',emit=ignore,approve=ignore,save_session=ignore)
    assert result['status']=='completed'


@pytest.mark.asyncio
@pytest.mark.parametrize('provider', ['codex', 'acp'])
async def test_native_exit_cancels_pending_host_question_or_approval(tmp_path, provider):
    spec = peer(tmp_path, '''
def send(**v):print(json.dumps(v),flush=True)
for line in sys.stdin:
 q=json.loads(line);m=q.get('method')
 if m=='initialize':send(id=q['id'],result={'protocolVersion':1,'agentCapabilities':{}})
 elif m=='thread/start':send(id=q['id'],result={'thread':{'id':'thread'}})
 elif m=='session/new':send(id=q['id'],result={'sessionId':'session'})
 elif m=='turn/start':
  send(id=q['id'],result={'turn':{'id':'turn'}})
  send(id='input',method='item/tool/requestUserInput',params={'questions':[{'id':'q','question':'Choose','options':[]}]})
  time.sleep(.1);break
 elif m=='session/prompt':
  send(id='permission',method='session/request_permission',params={'sessionId':'session','toolCall':{'title':'Edit'},'options':[]})
  time.sleep(.1);break
''', provider=provider)
    released = asyncio.Event()
    async def approve(*_):
        try: await asyncio.Future()
        finally: released.set()
    async def ignore(*_):pass
    driver = run_codex if provider=='codex' else run_acp
    with pytest.raises(AgentProtocolError,match='awaiting a response'):
        await asyncio.wait_for(driver(spec,prompt='fixture',model='',session_id='',emit=ignore,approve=approve,save_session=ignore),3)
    assert released.is_set()


async def _wait_for_peer_file(path):
    async with asyncio.timeout(3):
        while not path.exists():
            await asyncio.sleep(.005)


@pytest.mark.asyncio
async def test_codex_request_resolved_before_turn_start_reply_never_publishes_control(tmp_path):
    late_answer = tmp_path / "late-answer"
    spec = peer(tmp_path, f'''
from pathlib import Path
def send(**v):print(json.dumps(v),flush=True)
for line in sys.stdin:
 q=json.loads(line);m=q.get('method')
 if m=='initialize':send(id=q['id'],result={{}})
 elif m=='thread/start':send(id=q['id'],result={{'thread':{{'id':'thread'}}}})
 elif m=='turn/start':
  send(id=17,method='item/tool/requestUserInput',params={{'threadId':'thread','turnId':'turn','questions':[]}})
  send(method='serverRequest/resolved',params={{'threadId':'thread','requestId':17}})
  send(id=q['id'],result={{'turn':{{'id':'turn'}}}})
  send(method='turn/completed',params={{'threadId':'thread','turn':{{'id':'turn','status':'completed'}}}})
 elif q.get('id')==17:Path({str(late_answer)!r}).touch()
''')
    published = []

    async def approve(*args):
        published.append(args)
        await asyncio.Future()

    async def ignore(*_):
        pass

    result = await asyncio.wait_for(run_codex(
        spec, prompt="fixture", model="", session_id="", emit=ignore,
        approve=approve, save_session=ignore), 3)
    assert result["status"] == "completed"
    assert published == [], "a request already retired by its native owner has no live control"
    assert not late_answer.exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("pause_after_publication", [False, True])
async def test_codex_resolution_retires_scheduler_control_before_or_after_waiter_registration(
    tmp_path, monkeypatch, pause_after_publication,
):
    from backend.tests.official_agents.test_official_agent_conversation import official_session
    from backend.tests.official_agents.test_official_agent_lifecycle import finish_run

    entered = tmp_path / "entered"
    spec = peer(tmp_path, f'''
from pathlib import Path
def send(**v):print(json.dumps(v),flush=True)
for line in sys.stdin:
 q=json.loads(line);m=q.get('method')
 if m=='initialize':send(id=q['id'],result={{}})
 elif m=='thread/start':send(id=q['id'],result={{'thread':{{'id':'thread'}}}})
 elif m=='turn/start':
  send(id=q['id'],result={{'turn':{{'id':'turn'}}}})
  send(id=17,method='item/commandExecution/requestApproval',params={{'threadId':'thread','turnId':'turn','command':'pwd','cwd':'.'}})
  while not Path({str(entered)!r}).exists():time.sleep(.005)
  send(method='serverRequest/resolved',params={{'threadId':'thread','requestId':17}})
  send(method='turn/completed',params={{'threadId':'thread','turn':{{'id':'turn','status':'completed'}}}})
''')
    async with official_session(tmp_path, monkeypatch) as (host, socket, service, _, conversation_id):
        monkeypatch.setattr(service, "connection_launch_spec", lambda *args, **kwargs: spec)
        if pause_after_publication:
            original_send = host.send_event

            async def paused_send(event):
                await original_send(event)
                if event.type == "approval_request":
                    entered.touch()
                    await asyncio.Future()

            monkeypatch.setattr(host, "send_event", paused_send)
        await host.start_agent_run("Native owner retired the request", conversation_id=conversation_id)
        if not pause_after_publication:
            async with asyncio.timeout(5):
                while not host.turn_wait_state.pending_approvals:
                    await asyncio.sleep(.005)
            entered.touch()
        await finish_run(host, conversation_id)
        assert not host.turn_wait_state.pending_approval_payloads
        assert not host.turn_wait_state.waiter_ids()
        controls = [event for event in socket.sent if event.get("type") == "control_request"]
        cancellations = [event for event in socket.sent if event.get("type") == "approval.cancelled"]
        assert len(controls) == len(cancellations) == 1
        assert cancellations[0]["request_ids"] == [controls[0]["request_id"]]
        assert cancellations[0]["conversation_id"] == conversation_id


@pytest.mark.asyncio
@pytest.mark.parametrize("method,request_id", [
    ("item/commandExecution/requestApproval", 17),
    ("item/fileChange/requestApproval", "17"),
    ("item/tool/requestUserInput", 17),
    ("item/permissions/requestApproval", "17"),
])
async def test_codex_resolved_host_request_releases_waiter_and_reuses_live_daemon(
    tmp_path, monkeypatch, method, request_id,
):
    from backend.official_agents import codex_runtime
    from backend.official_agents.codex_pool import CodexDaemonPool

    entered = tmp_path / "entered"
    guards_sent = tmp_path / "guards-sent"
    resolve = tmp_path / "resolve"
    late_answer = tmp_path / "late-answer"
    wrong_type_id = str(request_id) if isinstance(request_id, int) else int(request_id)
    spec = peer(tmp_path, f'''
from pathlib import Path
turns=0
def send(**v):print(json.dumps(v),flush=True)
for line in sys.stdin:
 q=json.loads(line);m=q.get('method')
 if m=='initialize':send(id=q['id'],result={{}})
 elif m=='thread/start':send(id=q['id'],result={{'thread':{{'id':'thread'}}}})
 elif m=='turn/start':
  turns+=1;turn='turn-'+str(turns)
  send(id=q['id'],result={{'turn':{{'id':turn}}}})
  if turns==1:
   send(id={request_id!r},method={method!r},params={{'threadId':'thread','turnId':turn,'command':'pwd','questions':[],'permissions':{{}}}})
   while not Path({str(entered)!r}).exists():time.sleep(.005)
   send(method='serverRequest/resolved',params={{'threadId':'another-thread','requestId':{request_id!r}}})
   send(method='serverRequest/resolved',params={{'threadId':'thread','requestId':{wrong_type_id!r}}})
   Path({str(guards_sent)!r}).touch()
   while not Path({str(resolve)!r}).exists():time.sleep(.005)
   send(method='serverRequest/resolved',params={{'threadId':'thread','requestId':{request_id!r}}})
  send(method='turn/completed',params={{'threadId':'thread','turn':{{'id':turn,'status':'completed'}}}})
 elif q.get('id')=={request_id!r} and m is None:Path({str(late_answer)!r}).touch()
''')
    spec.update(connection_id="owned-native-request", persistent=True)
    pool = CodexDaemonPool()
    monkeypatch.setattr(codex_runtime, "acquire_codex_session", pool.acquire)
    released = asyncio.Event()

    async def approve(*_):
        entered.touch()
        try:
            await asyncio.Future()
        finally:
            released.set()

    async def ignore(*_):
        pass

    async def run_turn():
        return await run_codex(spec, prompt="fixture", model="", session_id="",
                               emit=ignore, approve=approve, save_session=ignore)

    task = asyncio.create_task(run_turn())
    try:
        await _wait_for_peer_file(guards_sent)
        assert not released.is_set(), "a foreign owner or differently typed id must not resolve the request"
        assert not task.done()
        client = next(iter(pool._entries.values())).client
        native_pid = client.process.pid
        resolve.touch()
        assert (await asyncio.wait_for(task, 3))["status"] == "completed"
        assert released.is_set()
        assert client.process.returncode is None
        assert client._server_requests == {}
        assert (await asyncio.wait_for(run_turn(), 3))["status"] == "completed"
        assert next(iter(pool._entries.values())).client.process.pid == native_pid
        assert not late_answer.exists()
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await pool.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["respond", "resolve", "close"])
async def test_codex_request_lifetime_retires_on_response_resolution_and_close(tmp_path, outcome):
    from backend.official_agents.transport import CodexClient

    late_answer = tmp_path / "late-answer"
    spec = peer(tmp_path, f'''
from pathlib import Path
def send(**v):print(json.dumps(v),flush=True)
for line in sys.stdin:
 q=json.loads(line);m=q.get('method')
 if m=='initialize':send(id=q['id'],result={{}})
 elif m=='trigger':
  send(id=q['id'],result={{}})
  send(id='host-request',method='item/tool/requestUserInput',params={{'threadId':'thread','turnId':'turn','questions':[]}})
  if {outcome == "resolve"!r}:send(method='serverRequest/resolved',params={{'threadId':'thread','requestId':'host-request'}})
 elif m=='probe':send(id=q['id'],result={{'alive':True}})
 elif q.get('id')=='host-request':Path({str(late_answer)!r}).touch()
''')
    async with CodexClient(spec) as client:
        await client.initialize()
        await client.request("trigger")
        request = await asyncio.wait_for(client.notifications.get(), 3)
        lifetime = client.server_request_lifetime(request)
        assert lifetime is not None
        if outcome == "resolve":
            await asyncio.wait_for(asyncio.shield(lifetime), 3)
            await client.respond(request["id"], {"answers": {}})
            assert client._server_requests == {}
            assert await client.request("probe") == {"alive": True}
            assert not late_answer.exists()
        elif outcome == "close":
            assert not lifetime.done()
            await client.close()
            assert lifetime.cancelled()
            assert client._server_requests == {}
        else:
            assert not lifetime.done()
            await client.respond(request["id"], {"answers": {}})
            assert lifetime.cancelled()
            assert client._server_requests == {}
            assert await client.request("probe") == {"alive": True}
            assert late_answer.exists()


@pytest.mark.asyncio
async def test_codex_resolution_while_response_waits_for_writer_omits_late_answer(tmp_path):
    from backend.official_agents.transport import CodexClient

    resolve = tmp_path / "resolve"
    late_answer = tmp_path / "late-answer"
    spec = peer(tmp_path, f'''
from pathlib import Path
def send(**v):print(json.dumps(v),flush=True)
for line in sys.stdin:
 q=json.loads(line);m=q.get('method')
 if m=='initialize':send(id=q['id'],result={{}})
 elif m=='trigger':
  send(id=q['id'],result={{}})
  send(id=17,method='item/tool/requestUserInput',params={{'threadId':'thread','turnId':'turn','questions':[]}})
  while not Path({str(resolve)!r}).exists():time.sleep(.005)
  send(method='serverRequest/resolved',params={{'threadId':'thread','requestId':17}})
 elif m=='probe':send(id=q['id'],result={{'alive':True}})
 elif q.get('id')==17:Path({str(late_answer)!r}).touch()
''')
    async with CodexClient(spec) as client:
        await client.initialize()
        await client.request("trigger")
        request = await asyncio.wait_for(client.notifications.get(), 3)
        lifetime = client.server_request_lifetime(request)
        assert lifetime is not None and not lifetime.done()
        async with client._write_lock:
            response = asyncio.create_task(client.respond(request["id"], {"answers": {}}))
            await asyncio.sleep(0)
            assert not response.done()
            resolve.touch()
            await asyncio.wait_for(asyncio.shield(lifetime), 3)
        await asyncio.wait_for(response, 3)
        assert client._server_requests == {}
        assert await client.request("probe") == {"alive": True}
        assert not late_answer.exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", [
    "canonical-with-effort",
    "canonical-no-effort",
    "legacy-binding",
    "legacy-refused-wrong-effort",
    "legacy-refused-no-thought",
    "legacy-refused-empty",
])
async def test_acp_antigravity_164_canonical_and_legacy_model_switching(tmp_path, case):
    model_map = {
        "canonical-with-effort": ("gemini-4-carbon", "medium"),
        "canonical-no-effort": ("gemini-pro-orchestrator-neon", None),
        "legacy-binding": ("gemini-4-neon-medium", None),
        "legacy-refused-wrong-effort": ("gemini-4-neon-medium", None),
        "legacy-refused-no-thought": ("gemini-4-neon-medium", None),
        "legacy-refused-empty": ("gemini-4-neon-medium", None),
    }
    selected_model, effort = model_map[case]
    spec = peer(tmp_path, f"case = {case!r}\n" + """
def send(**v):
    print(json.dumps(v), flush=True)
def model_opt(val):
    return {
        'id': 'model', 'category': 'model', 'type': 'select', 'currentValue': val,
        'options': [
            {'value': 'gemini-4-neon', 'name': 'Gemini Neon'},
            {'value': 'gemini-4-carbon', 'name': 'Gemini Carbon'},
            {'value': 'gemini-pro-orchestrator-neon', 'name': 'Gemini Pro Orchestrator Neon'},
        ],
    }
def thought_opt(val, levels):
    return {
        'id': 'thought_level', 'category': 'thought_level', 'type': 'select',
        'currentValue': val, 'options': [{'value': x} for x in levels],
    }
for line in sys.stdin:
    req = json.loads(line)
    method = req.get('method')
    params = req.get('params') or {}
    with open('calls.jsonl', 'a') as log:
        print(json.dumps({'method': method, 'params': params}), file=log)
    result = {}
    if method == 'initialize':
        result = {'protocolVersion': 1, 'agentCapabilities': {}}
    elif method == 'authenticate':
        result = {}
    elif method == 'session/new':
        result = {
            'sessionId': 'ag-164',
            'models': {
                'currentModelId': 'gemini-4-neon-high',
                'availableModels': [
                    {'modelId': 'gemini-4-neon-high', 'name': 'Gemini Neon (High)'},
                    {'modelId': 'gemini-4-neon-medium', 'name': 'Gemini Neon (Medium)'},
                    {'modelId': 'gemini-4-carbon-high', 'name': 'Gemini Carbon (High)'},
                    {'modelId': 'gemini-pro-orchestrator-neon', 'name': 'Gemini Pro Orchestrator Neon'},
                ],
            },
            'configOptions': [
                model_opt('gemini-4-neon'),
                thought_opt('high', ['low', 'medium', 'high', 'xhigh']),
            ],
        }
    elif method == 'session/set_config_option':
        cid = params['configId']
        val = params['value']
        if cid == 'model' and val == 'gemini-4-carbon':
            result = {'configOptions': [model_opt('gemini-4-carbon'), thought_opt('high', ['low', 'medium', 'high'])]}
        elif cid == 'thought_level' and val == 'medium':
            result = {'configOptions': [model_opt('gemini-4-carbon'), thought_opt('medium', ['low', 'medium', 'high'])]}
        elif cid == 'model' and val == 'gemini-pro-orchestrator-neon':
            result = {'configOptions': [model_opt('gemini-pro-orchestrator-neon')]}
        elif cid == 'model' and val == 'gemini-4-neon-medium':
            if case == 'legacy-binding':
                result = {'configOptions': [model_opt('gemini-4-neon'), thought_opt('medium', ['low', 'medium', 'high', 'xhigh'])]}
            elif case == 'legacy-refused-wrong-effort':
                result = {'configOptions': [model_opt('gemini-4-neon'), thought_opt('high', ['low', 'medium', 'high', 'xhigh'])]}
            elif case == 'legacy-refused-no-thought':
                result = {'configOptions': [model_opt('gemini-4-neon')]}
            else:
                result = {}
    elif method == 'session/prompt':
        result = {'stopReason': 'end_turn'}
    if 'id' in req:
        send(id=req['id'], result=result)
""", provider="antigravity")
    if effort is not None:
        spec["reasoning_effort"] = effort

    async def ignore(*_):
        pass

    task = run_acp(spec, prompt="hi", model=selected_model, session_id="", emit=ignore, approve=ignore, save_session=ignore)
    if case.startswith("legacy-refused"):
        with pytest.raises(AgentProtocolError):
            await asyncio.wait_for(task, 5)
        calls = [json.loads(line) for line in (tmp_path / "calls.jsonl").read_text().splitlines()]
        assert not any(c["method"] == "session/prompt" for c in calls)
    else:
        res = await asyncio.wait_for(task, 5)
        assert res["status"] == "completed"
        calls = [json.loads(line) for line in (tmp_path / "calls.jsonl").read_text().splitlines()]
        session_methods = [c["method"] for c in calls if c["method"].startswith("session/")]
        if case == "canonical-with-effort":
            assert session_methods == ["session/new", "session/set_config_option", "session/set_config_option", "session/prompt"]
            assert calls[3]["params"]["value"] == "gemini-4-carbon"
            assert calls[4]["params"]["value"] == "medium"
        elif case == "canonical-no-effort":
            assert session_methods == ["session/new", "session/set_config_option", "session/prompt"]
            assert calls[3]["params"]["value"] == "gemini-pro-orchestrator-neon"
        else:
            assert session_methods == ["session/new", "session/set_config_option", "session/prompt"]
            assert calls[3]["params"]["value"] == "gemini-4-neon-medium"


@pytest.mark.asyncio
@pytest.mark.parametrize("exit_code", [126, 127])
async def test_rpc_startup_exit_126_127_reports_safe_message_without_stderr_leak(tmp_path, exit_code):
    from backend.services.official_agents_service import _safe_message

    script = tmp_path / f"fail_{exit_code}.sh"
    script.write_text(f"#!/bin/sh\necho 'SECRET_TOKEN_sk-test-123' >&2\nexit {exit_code}\n")
    script.chmod(0o755)
    spec = {
        "command": str(script),
        "args": [],
        "cwd": str(tmp_path),
        "provider": "codex",
        "env": recovery_process_env(tmp_path),
    }
    async with JsonRpcClient(spec) as client:
        with pytest.raises(AgentProtocolError) as exc_info:
            await client.request("initialize", {}, timeout=5)
    assert exc_info.value.safe is True
    assert exc_info.value.code == exit_code
    msg = _safe_message(exc_info.value)
    assert f"退出码 {exit_code}" in msg
    assert "无法启动" in msg
    assert "SECRET_TOKEN" not in msg
    assert "sk-test-123" not in msg

