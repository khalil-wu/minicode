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


def _antigravity_164_dual_payload():
    legacy = [
        ("gemini-4-neon-high", "Gemini Neon (High)"),
        ("gemini-4-neon-xhigh", "Gemini Neon (XHigh)"),
        ("gemini-4-neon-medium", "Gemini Neon (Medium)"),
        ("gemini-4-neon-low", "Gemini Neon (Low)"),
        ("gemini-4-carbon-high", "Gemini Carbon (High)"),
        ("gemini-4-carbon-medium", "Gemini Carbon (Medium)"),
        ("gemini-4-carbon-low", "Gemini Carbon (Low)"),
        ("gemini-helium-high", "Gemini Helium (High)"),
        ("gemini-helium-xhigh", "Gemini Helium (XHigh)"),
        ("gemini-helium-medium", "Gemini Helium (Medium)"),
        ("gemini-helium-low", "Gemini Helium (Low)"),
        ("gemini-4-hydrogen-high", "Gemini Hydrogen (High)"),
        ("gemini-4-hydrogen-xhigh", "Gemini Hydrogen (XHigh)"),
        ("gemini-4-hydrogen-medium", "Gemini Hydrogen (Medium)"),
        ("gemini-4-hydrogen-low", "Gemini Hydrogen (Low)"),
        ("gemini-pro-orchestrator-neon", "Gemini Pro Orchestrator Neon"),
        ("gemini-pro-orchestrator", "Gemini Pro Orchestrator"),
        ("claude-opus-5-5-high", "Claude Opus 5.5 (High)"),
        ("claude-opus-5-5-medium", "Claude Opus 5.5 (Medium)"),
        ("claude-opus-5-5-low", "Claude Opus 5.5 (Low)"),
        ("claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"),
        ("claude-sonnet-5-5-medium", "Claude Sonnet 5.5 (Medium)"),
        ("claude-sonnet-5-5-low", "Claude Sonnet 5.5 (Low)"),
    ]
    canonical = [
        ("gemini-4-neon", "Gemini Neon"),
        ("gemini-4-carbon", "Gemini Carbon"),
        ("gemini-helium", "Gemini Helium"),
        ("gemini-4-hydrogen", "Gemini Hydrogen"),
        ("gemini-pro-orchestrator-neon", "Gemini Pro Orchestrator Neon"),
        ("gemini-pro-orchestrator", "Gemini Pro Orchestrator"),
        ("claude-opus-5-5", "Claude Opus 5.5"),
        ("claude-sonnet-5-5", "Claude Sonnet 5.5"),
    ]
    return {
        "sessionId": "ag-164-session",
        "models": {
            "currentModelId": "gemini-4-neon-high",
            "availableModels": [
                {
                    "modelId": model_id,
                    "name": name,
                    **({"description": "Legacy orchestrator description"} if model_id == "gemini-pro-orchestrator" else {}),
                }
                for model_id, name in legacy
            ],
        },
        "configOptions": [
            {
                "id": "model",
                "category": "model",
                "type": "select",
                "currentValue": "gemini-4-neon",
                "options": [{"value": model_id, "name": name} for model_id, name in canonical],
            },
            {
                "id": "thought_level",
                "category": "thought_level",
                "type": "select",
                "currentValue": "high",
                "options": [{"value": level} for level in ["low", "medium", "high", "xhigh"]],
            },
        ],
    }


def test_acp_dual_payload_returns_only_canonical_config_models_with_default_effort():
    payload = _antigravity_164_dual_payload()
    models = OfficialAgentsService._acp_models(payload)
    assert [m["id"] for m in models] == [
        "gemini-4-neon",
        "gemini-4-carbon",
        "gemini-helium",
        "gemini-4-hydrogen",
        "gemini-pro-orchestrator-neon",
        "gemini-pro-orchestrator",
        "claude-opus-5-5",
        "claude-sonnet-5-5",
    ]
    by_id = {m["id"]: m for m in models}
    assert by_id["gemini-4-neon"]["reasoning_efforts"] == ["low", "medium", "high", "xhigh"]
    assert by_id["gemini-4-neon"]["default_reasoning_effort"] == "high"
    assert by_id["gemini-pro-orchestrator"]["description"] == "Legacy orchestrator description"
    for other_id, model in by_id.items():
        if other_id != "gemini-4-neon":
            assert model["reasoning_efforts"] == []
            assert "default_reasoning_effort" not in model


@pytest.mark.asyncio
@pytest.mark.parametrize("probe_mode", ["per-model", "raises", "empty-ack"])
async def test_antigravity_refresh_probes_per_model_thought_levels_and_handles_missing_support(tmp_path, probe_mode):
    from backend.tests.official_agents.test_official_agents_service import NativeClient

    payload = _antigravity_164_dual_payload()
    per_model_thought = {
        "gemini-4-carbon": ("high", ["low", "medium", "high"]),
        "gemini-helium": ("high", ["low", "medium", "high", "xhigh"]),
        "gemini-4-hydrogen": ("high", ["low", "medium", "high", "xhigh"]),
        "gemini-pro-orchestrator-neon": None,
        "gemini-pro-orchestrator": None,
        "claude-opus-5-5": ("medium", ["low", "medium", "high"]),
        "claude-sonnet-5-5": ("medium", ["low", "medium", "high"]),
    }

    class AntigravityClient(NativeClient):
        def __init__(self):
            super().__init__()
            self.initialize_result = {"agentInfo": {"version": "1.6.4"}}
            self.probed = []

        async def request(self, method, params=None, timeout=30):
            if method == "authenticate":
                return {}
            if method == "session/new":
                return payload
            if method == "session/set_config_option":
                self.probed.append(params["value"])
                if probe_mode == "raises":
                    raise RuntimeError("unsupported")
                if probe_mode == "empty-ack":
                    return {}
                model_id = params["value"]
                thought = per_model_thought[model_id]
                options = [{"id": "model", "category": "model", "type": "select", "currentValue": model_id}]
                if thought is not None:
                    default_level, levels = thought
                    options.append({
                        "id": "thought_level",
                        "category": "thought_level",
                        "type": "select",
                        "currentValue": default_level,
                        "options": [{"value": level} for level in levels],
                    })
                return {"configOptions": options}
            return {}

    service = OfficialAgentsService(state_dir=tmp_path, client_factory=lambda spec: AntigravityClient())
    try:
        created = (await service.create({"provider": "antigravity"}))["connection"]
        cid = created["id"]
        client = AntigravityClient()
        await service._antigravity_refresh(cid, client, {"cwd": str(tmp_path)})
        models = service._snapshots[cid]["models"]
        assert len(models) == 8
        by_id = {m["id"]: m for m in models}
        assert by_id["gemini-4-neon"]["reasoning_efforts"] == ["low", "medium", "high", "xhigh"]
        assert by_id["gemini-4-neon"]["default_reasoning_effort"] == "high"
        if probe_mode == "per-model":
            assert set(client.probed) == set(per_model_thought)
            assert by_id["gemini-4-carbon"]["reasoning_efforts"] == ["low", "medium", "high"]
            assert by_id["gemini-4-carbon"]["default_reasoning_effort"] == "high"
            assert by_id["claude-opus-5-5"]["reasoning_efforts"] == ["low", "medium", "high"]
            assert by_id["claude-opus-5-5"]["default_reasoning_effort"] == "medium"
            assert by_id["gemini-pro-orchestrator-neon"]["reasoning_efforts"] == []
            assert "default_reasoning_effort" not in by_id["gemini-pro-orchestrator-neon"]
            assert by_id["gemini-pro-orchestrator"]["reasoning_efforts"] == []
            assert "default_reasoning_effort" not in by_id["gemini-pro-orchestrator"]
        else:
            assert by_id["gemini-4-carbon"]["reasoning_efforts"] == []
            assert "default_reasoning_effort" not in by_id["gemini-4-carbon"]
    finally:
        await service.close()


def test_model_catalog_preserves_valid_default_reasoning_effort_and_omits_invalid(tmp_path):
    from backend.official_agents.model_catalog import AcpModelCatalog

    index = tmp_path / "secrets" / "conn.json"
    index.parent.mkdir(parents=True)
    index.write_text("{}")
    catalog = AcpModelCatalog(index)
    spec = {"env": {"TOKEN": "super-secret-value"}, "catalog_owner": "owner-1"}
    raw = [
        {"id": "valid", "name": "Valid", "reasoning_efforts": ["low", "medium", "high"], "default_reasoning_effort": "medium"},
        {"id": "absent", "name": "Absent", "reasoning_efforts": ["low", "high"]},
        {"id": "not-listed", "name": "Not Listed", "reasoning_efforts": ["low", "high"], "default_reasoning_effort": "xhigh"},
        {"id": "secret-default", "name": "Secret", "reasoning_efforts": ["low", "super-secret-value"], "default_reasoning_effort": "super-secret-value"},
        {"id": "non-string", "name": "Non String", "reasoning_efforts": ["low"], "default_reasoning_effort": 42},
    ]
    live = catalog.filter_and_save(spec, raw, {"TOKEN"})
    live_by_id = {m["id"]: m for m in live}
    assert live_by_id["valid"]["default_reasoning_effort"] == "medium"
    assert "default_reasoning_effort" not in live_by_id["absent"]
    assert "default_reasoning_effort" not in live_by_id["not-listed"]
    assert "default_reasoning_effort" not in live_by_id["secret-default"]
    assert "default_reasoning_effort" not in live_by_id["non-string"]
    restored = {m["id"]: m for m in catalog.read("owner-1")}
    assert restored["valid"] == {"id": "valid", "name": "Valid", "reasoning_efforts": ["low", "medium", "high"], "default_reasoning_effort": "medium"}
    assert "default_reasoning_effort" not in restored["absent"]
    assert "default_reasoning_effort" not in restored["not-listed"]
    assert "default_reasoning_effort" not in restored["secret-default"]
    assert "default_reasoning_effort" not in restored["non-string"]
