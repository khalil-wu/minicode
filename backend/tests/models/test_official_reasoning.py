"""Reasoning selections never fall through to API parameters or unknown native fields."""
import asyncio
import json
from contextlib import asynccontextmanager

import pytest
from fastapi import HTTPException

from backend.api import routes_official_conversations as routes
from backend.official_agents.reasoning import validate_reasoning_effort
from backend.official_agents.session_store import OfficialSessionStore
from backend.services.official_agents_service import OfficialAgentsService, OfficialAgentError
from backend.tests.official_agents.test_official_agent_conversation import official_session
from backend.tests.official_agents.test_official_agent_transport import peer


@pytest.mark.parametrize("effort", ["", "unknown", True, 42])
def test_unknown_effort_rejected(effort):
    with pytest.raises(ValueError):
        validate_reasoning_effort([{"id": "m", "reasoning_efforts": ["high"]}], "m", effort)
    assert validate_reasoning_effort([], "", None) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("provider", ["cursor", "pi", "opencode"])
async def test_unconfirmed_runtimes_never_advertise_or_ignore_effort(provider):
    from types import SimpleNamespace
    from backend.official_agents.runtime import run_official_turn
    published = {}
    model = {"id": "native", "reasoning_efforts": ["high"],
        "parameters": [{"id": "opaque", "values": [{"value": "high"}]}],
        "variants": [{"displayName": "Native", "params": [{"id": "opaque", "value": "high"}]}]}
    async def probe(): return {"models": [model]}
    service = SimpleNamespace(get_connection_config=lambda _: {"provider": provider},
        _publish=lambda _, **fields: published.update(fields))
    await OfficialAgentsService._other_refresh(service, "fixture", SimpleNamespace(probe=probe))
    public = published["models"][0]
    assert public["reasoning_efforts"] == []
    if provider == "cursor":
        assert public["parameters"][0]["id"] == "opaque"
        assert public["variants"][0]["params"] == [{"id": "opaque", "value": "high"}]
    with pytest.raises(ValueError, match="not supported"):
        await run_official_turn({"provider": provider, "reasoning_effort": "high"})


@pytest.mark.asyncio
async def test_muse_catalog_and_dispatch_preserve_native_effort(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from backend.official_agents.runtime import run_official_turn

    published = {}
    async def probe():
        return {"models": [{"id": "native", "reasoning_efforts": ["low", "ultra"]}]}
    service = SimpleNamespace(get_connection_config=lambda _: {"provider": "muse"},
        _publish=lambda _, **fields: published.update(fields))
    await OfficialAgentsService._other_refresh(service, "fixture", SimpleNamespace(probe=probe))
    assert published["models"][0]["reasoning_efforts"] == ["low", "ultra"]
    run = AsyncMock(return_value={"status": "completed"})
    monkeypatch.setattr("backend.official_agents.sdk_runtime.run_muse", run)
    spec = {"provider": "muse", "reasoning_effort": "ultra"}
    await run_official_turn(spec)
    run.assert_awaited_once_with(spec)


@pytest.mark.asyncio
async def test_selection_persistence_clear_switch_and_creation_validation(tmp_path, monkeypatch):
    async with official_session(tmp_path, monkeypatch) as (host, _, service, cid, owner):
        await service.start(cid, "refresh")
        await service._tasks[cid]
        service._snapshots[cid]["models"][0]["reasoning_efforts"] = ["high", "low"]
        request = routes.OfficialConversationModel(model="model-fixture", reasoning_effort="high")
        result = await routes.set_official_conversation_model(owner, request, session_id=host.session_id)
        assert result["binding"]["reasoning_effort"] == "high"
        fresh = type(host.conversation_repo)(host.conversation_repo.storage_root)
        assert OfficialSessionStore(fresh).get(owner)["reasoning_effort"] == "high"
        for model, effort in [("model-fixture", "invented"), ("next", "high"), ("", "high")]:
            with pytest.raises(HTTPException) as error:
                await routes.set_official_conversation_model(owner, routes.OfficialConversationModel(model=model, reasoning_effort=effort), session_id=host.session_id)
            assert error.value.status_code == 422
            assert OfficialSessionStore(fresh).get(owner)["reasoning_effort"] == "high"
        result = await routes.set_official_conversation_model(owner, routes.OfficialConversationModel(model="next"), session_id=host.session_id)
        assert "reasoning_effort" not in result["binding"]
        created = await service.create_bound_conversation(host.conversation_repo, cid, "model-fixture", reasoning_effort="low", projectless_base=str(tmp_path))
        assert OfficialSessionStore(fresh).get(created.id)["reasoning_effort"] == "low"
        copied = host.conversation_repo.clone_conversation(created.id)
        assert OfficialSessionStore(fresh).get(copied.id)["reasoning_effort"] == "low"
        cleared = await routes.set_official_conversation_model(created.id,
            routes.OfficialConversationModel(model="model-fixture", reasoning_effort=None), session_id=host.session_id)
        assert "reasoning_effort" not in cleared["binding"]
        with pytest.raises(OfficialAgentError) as error:
            await service.create_bound_conversation(host.conversation_repo, cid, "next", reasoning_effort="high", projectless_base=str(tmp_path))
        assert error.value.status_code == 422
        with pytest.raises(HTTPException) as error:
            await routes.new_official_conversation(cid, routes.NewOfficialConversation(session_id=host.session_id, model="next", reasoning_effort="high"))
        assert error.value.status_code == 422


@pytest.mark.asyncio
@pytest.mark.parametrize("effort", [None, "high"])
async def test_codex_native_turn_wire_omits_unselected_effort(tmp_path, effort):
    from backend.official_agents.codex_runtime import run_codex
    spec = peer(tmp_path, '''
def send(**v): print(json.dumps(v),flush=True)
for line in sys.stdin:
 q=json.loads(line);m=q.get('method');p=q.get('params',{})
 if m=='initialize': send(id=q['id'],result={})
 elif m=='thread/start':
  assert 'effort' not in p
  send(id=q['id'],result={'thread':{'id':'native'}})
 elif m=='turn/start':
  open('turn.json','w').write(json.dumps(p))
  send(id=q['id'],result={'turn':{'id':'turn'}})
  send(method='turn/completed',params={'turn':{'id':'turn','status':'completed'}})
''')
    if effort is not None: spec["reasoning_effort"] = effort
    async def noop(*args): pass
    await run_codex(spec, prompt="fixture", model="native-model", session_id="", emit=noop, approve=noop, save_session=noop)
    wire = json.loads((tmp_path / "turn.json").read_text())
    assert wire.get("effort") == effort
    assert ("effort" in wire) == (effort is not None)


@pytest.mark.asyncio
@pytest.mark.parametrize("effort", [None, "high"])
async def test_claude_bridge_wire_omits_unselected_effort(monkeypatch, effort):
    from backend.official_agents import claude_runtime
    calls = []
    class Client:
        notifications = asyncio.Queue()
        async def __aenter__(self): return self
        async def __aexit__(self, *args): pass
        async def request(self, method, params, **kwargs):
            calls.append(params)
            return {"status": "completed"}
    monkeypatch.setattr(claude_runtime, "JsonRpcClient", lambda spec: Client())
    monkeypatch.setattr(claude_runtime, "_bridge_spec", lambda spec: spec)
    spec = {"command": "fixture", "cwd": "/fixture", **({"reasoning_effort": effort} if effort else {})}
    async def noop(*args): pass
    await claude_runtime.run_claude(spec, prompt="fixture", model="native", session_id="", emit=noop, approve=noop, save_session=noop)
    assert calls[0].get("effort") == effort
    assert ("effort" in calls[0]) == (effort is not None)


@pytest.mark.asyncio
@pytest.mark.parametrize("effort", [None, "high"])
async def test_real_claude_sdk_receives_top_level_effort_as_native_flag(tmp_path, effort):
    from backend.tests.official_agents.test_official_agent_cli_runtimes import CLAUDE_PEER, require_claude_sdk, executable, spec_for
    from backend.official_agents.claude_runtime import run_claude
    require_claude_sdk()
    source = "import pathlib,sys,json\npathlib.Path('arguments.json').write_text(json.dumps(sys.argv))\n" + CLAUDE_PEER
    spec = spec_for(tmp_path, executable(tmp_path, "claude-effort-fixture", source), "claude")
    if effort is not None: spec["reasoning_effort"] = effort
    async def noop(*args): pass
    async def deny(*args): return {"action": "reject"}
    async with asyncio.timeout(20):
        await run_claude(spec, prompt="fixture", model="native-model", session_id="", emit=noop, approve=deny, save_session=noop)
    args = json.loads((tmp_path / "arguments.json").read_text())
    flags = [arg for arg in args if arg.startswith("--effort=")]
    assert flags == ([f"--effort={effort}"] if effort is not None else [])


def test_acp_advertises_only_explicit_current_model_thought_category():
    result = {"configOptions": [
        {"id": "native-model", "category": "model", "type": "select", "currentValue": "one", "options": [{"value": "one"}, {"value": "two"}]},
        {"id": "opaque-parameter", "category": "thought_level", "type": "select", "options": [{"group": "efforts", "options": [{"value": "deep"}]}]},
    ]}
    models = OfficialAgentsService._acp_models(result)
    assert models[0]["reasoning_efforts"] == ["deep"]
    assert models[1]["reasoning_efforts"] == []
    result["configOptions"][1].pop("category")
    assert all(not m["reasoning_efforts"] for m in OfficialAgentsService._acp_models(result))


@pytest.mark.asyncio
@pytest.mark.parametrize("config_option", [False, True], ids=["model-id", "model-option"])
@pytest.mark.parametrize("resume", [False, True], ids=["new", "resume"])
async def test_antigravity_variant_uses_only_the_advertised_model_id(tmp_path, config_option, resume):
    from backend.official_agents.runtime import run_official_turn

    # A display suffix is not an ACP thought_level. Neither id is derivable from it.
    choices = [
        {"value": "opaque/7e", "name": "Gemini Neon (High)"},
        {"value": "opaque/2d", "name": "Gemini Neon (XHigh)"},
    ]
    if config_option:
        catalog = {"configOptions": [{
            "id": "picker-42", "category": "model", "type": "select", "currentValue": choices[0]["value"],
            "options": [{"group": "Gemini", "options": choices}],
        }]}
    else:
        catalog = {"models": {
            "currentModelId": choices[0]["value"],
            "availableModels": [{"modelId": c["value"], "name": c["name"]} for c in choices],
        }}
    models = OfficialAgentsService._acp_models(catalog)
    assert [(m["id"], m["name"], m["reasoning_efforts"]) for m in models] == [
        (choice["value"], choice["name"], []) for choice in choices
    ]
    selected = models[1]["id"]
    with pytest.raises(ValueError, match="Reasoning effort"):
        validate_reasoning_effort(models, selected, "xhigh")

    # Record the actual JSON-RPC requests from a fresh local transport process.
    spec = peer(tmp_path, f"catalog = {catalog!r}\n" + """
for line in sys.stdin:
    req = json.loads(line)
    method = req.get('method')
    with open('calls.jsonl', 'a') as log:
        print(line.strip(), file=log)
    result = {}
    if method == 'initialize':
        result = {'protocolVersion': 1, 'agentCapabilities': {'loadSession': True}}
    elif method in ('session/new', 'session/load'):
        result = dict(catalog, sessionId='session-73')
    elif method == 'session/prompt':
        result = {'stopReason': 'end_turn'}
    if 'id' in req:
        print(json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': result}), flush=True)
""", "antigravity")
    spec["reasoning_effort"] = validate_reasoning_effort(models, selected, None)
    saved = []

    async def save(value):
        saved.append(value)

    async def ignore(*args):
        pass

    result = await asyncio.wait_for(run_official_turn(
        spec, model=selected, prompt="fixture", session_id="session-73" if resume else "",
        emit=ignore, approve=ignore, save_session=save,
    ), 5)
    assert result["status"] == "completed"
    assert saved == ([] if resume else ["session-73"])
    calls = [json.loads(line) for line in (tmp_path / "calls.jsonl").read_text().splitlines()]
    session = [c for c in calls if c["method"].startswith("session/")]
    assert [c["method"] for c in session] == [
        "session/load" if resume else "session/new",
        "session/set_config_option" if config_option else "session/set_model",
        "session/prompt",
    ]
    assert session[1]["params"] == ({
        "sessionId": "session-73", "configId": "picker-42", "value": selected,
    } if config_option else {"sessionId": "session-73", "modelId": selected})
    assert session[2]["params"] == {
        "sessionId": "session-73", "prompt": [{"type": "text", "text": "fixture"}],
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("available", [True, False])
async def test_acp_uses_fresh_post_model_config_and_rejects_unknown_before_prompt(monkeypatch, available):
    from backend.official_agents import acp_runtime
    calls = []
    thought = {"id": "opaque-thought", "category": "thought_level", "type": "select", "options": [{"value": "deep"}]}
    class Client:
        initialize_result = {"agentCapabilities": {}}
        notifications = asyncio.Queue()
        async def request(self, method, params, **kwargs):
            calls.append((method, params))
            if method == "session/new":
                return {"sessionId": "native", "configOptions": [{"id": "model", "category": "model", "currentValue": "old"}, thought]}
            if method == "session/set_config_option":
                return {"configOptions": [thought] if available else []}
            if method == "session/prompt": return {"stopReason": "end_turn"}
    @asynccontextmanager
    async def opened(spec): yield Client()
    monkeypatch.setattr(acp_runtime, "open_official_agent", opened)
    async def noop(*args): pass
    spec = {"cwd": "/fixture", "reasoning_effort": "deep"}
    kwargs = dict(prompt="fixture", model="new", session_id="", emit=noop, approve=noop, save_session=noop)
    if available:
        await acp_runtime.run_acp(spec, **kwargs)
        assert ("session/set_config_option", {"sessionId": "native", "configId": "opaque-thought", "value": "deep"}) in calls
    else:
        with pytest.raises(RuntimeError, match="Reasoning effort"):
            await acp_runtime.run_acp(spec, **kwargs)
        assert not any(method == "session/prompt" for method, _ in calls)
