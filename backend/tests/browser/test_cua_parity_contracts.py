"""Regression tests for CUA metadata, confirmation policy, dual-surface inventory, browser errors, and tab initial observation."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import replace
import json
from pathlib import Path
import shutil
from types import SimpleNamespace

import httpx
import pytest

from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.run_context import RunContext
from backend.config import AppConfig, LLMSettings
from backend.llm.provider_contracts import ModelDefinition
from backend.mcp.client import MCPCallResult, MCPToolDef
from backend.mcp.registry import (
    CONFIRMATION_POLICIES_META_KEY,
    MCPToolProxy,
    build_confirmation_policies_request_meta,
    is_node_repl_backed_connector,
)
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tests.browser.test_cua_browser_runtime_contract import _joint_runtime, _body, _TARGET


def _model_snapshot(confirmation_policies):
    extra = (
        {"model_messages": {"confirmation_policies": confirmation_policies}}
        if confirmation_policies is not None
        else {}
    )
    model_info = ModelDefinition(
        provider="openai",
        id="test-cua-model",
        name="Test CUA Model",
        api="responses",
        base_url="https://api.openai.com/v1",
        extra=extra,
    )
    return ModelExecutionSnapshot(
        config=AppConfig(llm=LLMSettings(api_key="test-key")),
        llm=SimpleNamespace(provider="openai", model="test-cua-model"),
        model="test-cua-model",
        provider="openai",
        model_info=model_info,
    )


def _proxy_for(server_name: str, client, *, tool_name: str = "js", connector_id: str | None = None):
    meta = {"connector_id": connector_id} if connector_id else {}
    tool_def = MCPToolDef(
        name=tool_name,
        description="Execute JS",
        input_schema={"type": "object", "properties": {"code": {"type": "string"}}},
        meta=meta,
    )
    return MCPToolProxy(server_name, tool_def, client)


# ---------------------------------------------------------------------------
# 1. H-CUA-MODEL-CONFIRMATION-METADATA-MISSING
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "server,connector_id,expected",
    [
        ("cua_repl", None, True),
        ("node_repl", None, True),
        ("codex_apps", "connector_openai_browser", True),
        ("codex_apps", "connector_other", False),
        ("ordinary_mcp", None, False),
    ],
)
def test_node_repl_backed_connector_eligibility(server, connector_id, expected):
    assert is_node_repl_backed_connector(server, connector_id) is expected


def test_confirmation_policies_meta_preserves_verbatim_and_excludes_guardian():
    custom = {"browser_use": "  Browser policy\nLine 2", "computer_use": "\nComputer policy  "}
    ctx = ToolExecutionContext(
        permission=PermissionContext(),
        model_execution=_model_snapshot(custom),
        run_context=RunContext(session_source="desktop"),
    )
    assert build_confirmation_policies_request_meta(ctx, "cua_repl") == custom
    assert build_confirmation_policies_request_meta(ctx, "node_repl") == custom
    assert build_confirmation_policies_request_meta(ctx, "codex_apps", "connector_openai_browser") == custom
    assert build_confirmation_policies_request_meta(ctx, "ordinary_server") is None

    # Blank values stay verbatim so receiving runtimes own fallback.
    blank = {"browser_use": "   \t\n ", "computer_use": ""}
    blank_ctx = ToolExecutionContext(permission=PermissionContext(), model_execution=_model_snapshot(blank))
    assert build_confirmation_policies_request_meta(blank_ctx, "cua_repl") == blank

    # Unconfigured policies still produce an explicit empty dict for eligible servers.
    empty_ctx = ToolExecutionContext(permission=PermissionContext(), model_execution=_model_snapshot(None))
    assert build_confirmation_policies_request_meta(empty_ctx, "cua_repl") == {}

    # Guardian sessions are excluded via either run_context.session_source or metadata.
    guardian_run = ToolExecutionContext(
        permission=PermissionContext(),
        model_execution=_model_snapshot(custom),
        run_context=RunContext(session_source="guardian"),
    )
    assert build_confirmation_policies_request_meta(guardian_run, "cua_repl") is None
    guardian_meta = ToolExecutionContext(
        permission=PermissionContext(),
        model_execution=_model_snapshot(custom),
        metadata={"internal_session_source": "guardian"},
    )
    assert build_confirmation_policies_request_meta(guardian_meta, "cua_repl") is None


@pytest.mark.asyncio
async def test_mcp_tool_proxy_forwards_issuing_snapshot_confirmation_policies_to_real_cua_runtime(tmp_path, monkeypatch):
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        proxy = _proxy_for("cua_repl", runtime.client)
        policy_a = {"browser_use": "  Browser Policy A\nLine 2", "computer_use": "Computer Policy A\nWith details"}
        policy_b = {"browser_use": "Browser Policy B", "computer_use": "Computer Policy B"}
        blank_policy = {"browser_use": "  \t\n ", "computer_use": "   "}

        for label, configured in (
            ("custom_a", policy_a),
            ("custom_b", policy_b),
            ("blank", blank_policy),
            ("empty", {}),
            ("unconfigured", None),
        ):
            issuing_snapshot = _model_snapshot(configured)
            # Even if run_context later switches to another model (e.g. during approval wait),
            # the issuing step's context.model_execution snapshot must win.
            run = RunContext(session_source="desktop", model_execution=_model_snapshot(policy_b if label != "custom_b" else policy_a))
            context = ToolExecutionContext(
                permission=PermissionContext(),
                conversation_id="original-thread",
                turn_id=f"turn-{label}",
                tool_call_id=f"call-{label}",
                run_context=run,
                model_execution=issuing_snapshot,
            )
            result = await proxy.execute(
                {"code": "nodeRepl.write(JSON.stringify(nodeRepl.requestMeta))"},
                context=context,
            )
            assert not result.is_error, result.content
            received_meta = json.loads(result.content.split("Output:\n", 1)[-1].strip())
            expected = configured if isinstance(configured, dict) else {}
            assert received_meta[CONFIRMATION_POLICIES_META_KEY] == expected
            assert received_meta["x-codex-turn-metadata"]["turn_id"] == f"turn-{label}"

        # Guardian session does not attach openai/confirmation_policies.
        guardian_ctx = ToolExecutionContext(
            permission=PermissionContext(),
            conversation_id="original-thread",
            turn_id="turn-guardian",
            tool_call_id="call-guardian",
            run_context=RunContext(session_source="guardian"),
            model_execution=_model_snapshot(policy_a),
        )
        guardian_result = await proxy.execute(
            {"code": "nodeRepl.write(JSON.stringify(nodeRepl.requestMeta))"},
            context=guardian_ctx,
        )
        assert not guardian_result.is_error, guardian_result.content
        guardian_meta = json.loads(guardian_result.content.split("Output:\n", 1)[-1].strip())
        assert CONFIRMATION_POLICIES_META_KEY not in guardian_meta


@pytest.mark.asyncio
async def test_mcp_tool_proxy_does_not_pass_request_meta_for_ordinary_mcp_server():
    recorded = []

    class OrdinaryClient:
        connected = True

        async def call_tool(self, name, arguments, *, request_owner):
            recorded.append((name, arguments, request_owner))
            return MCPCallResult(content=[{"type": "text", "text": "ok"}], is_error=False)

    proxy = _proxy_for("ordinary_mcp", OrdinaryClient(), tool_name="ping")
    ctx = ToolExecutionContext(
        permission=PermissionContext(),
        model_execution=_model_snapshot({"computer_use": "Custom"}),
    )
    result = await proxy.execute({"code": "noop"}, context=ctx)
    assert not result.is_error
    assert len(recorded) == 1


# ---------------------------------------------------------------------------
# 2. H-CUA-CONFIRMATION-INSTRUCTIONS-MISSING
# ---------------------------------------------------------------------------


def test_bundled_computer_use_skill_contains_confirmations_policy_taxonomy():
    skill_path = Path(__file__).parents[2] / "plugins/bundled/computer-use/skills/computer-use/SKILL.md"
    content = skill_path.read_text(encoding="utf-8")
    for required in (
        "# Computer Use Confirmations Policy",
        "## Scope",
        "## Definitions",
        "### Types of Instruction",
        "### Sensitive Data & “Transmission”",
        "## Computer Use Confirmation Modes",
        "### 1) Hand-Off Required (User Must Do It)",
        "### 2) Always Confirm at Action-Time (Even If Pre-Approved)",
        "### 3) Pre-Approval Works (Otherwise Treat as “Always Confirm”)",
        "### 4) No Confirmation Needed (Always Allowed)",
        "## Computer Use Confirmation Hygiene",
    ):
        assert required in content, f"Missing section {required!r} in bundled computer-use SKILL.md"


@pytest.mark.asyncio
async def test_runtime_documentation_consumes_confirmation_policies_and_handles_omission_modes(tmp_path, monkeypatch):
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        proxy = _proxy_for("cua_repl", runtime.client)

        async def read_docs(policies, turn_id):
            ctx = ToolExecutionContext(
                permission=PermissionContext(),
                conversation_id="original-thread",
                turn_id=turn_id,
                tool_call_id=f"call-{turn_id}",
                run_context=RunContext(session_source="desktop"),
                model_execution=_model_snapshot(policies),
            )
            res = await proxy.execute({"code": "await cua.rewriteDocumentation()"}, context=ctx)
            assert not res.is_error, res.content
            return res.content

        # Default (empty policy) falls back to bundled confirmation policy taxonomy.
        default_doc = await read_docs({}, "doc-default")
        assert "# Computer Use Confirmations Policy" in default_doc
        assert "### 1) Hand-Off Required (User Must Do It)" in default_doc
        assert "### 2) Always Confirm at Action-Time (Even If Pre-Approved)" in default_doc
        assert "### 3) Pre-Approval Works (Otherwise Treat as “Always Confirm”)" in default_doc
        assert "### 4) No Confirmation Needed (Always Allowed)" in default_doc

        # Custom policies replace the default confirmation policy dynamically per execution.
        custom_doc = await read_docs(
            {"computer_use": "CUSTOM_COMPUTER_POLICY_MARKER", "browser_use": "CUSTOM_BROWSER_POLICY_MARKER"},
            "doc-custom",
        )
        assert "CUSTOM_COMPUTER_POLICY_MARKER" in custom_doc
        assert "CUSTOM_BROWSER_POLICY_MARKER" in custom_doc
        assert "# Computer Use Confirmations Policy" not in custom_doc

        # Blank policies fall back to the default confirmation policy.
        blank_doc = await read_docs({"computer_use": "  \n\t ", "browser_use": "   "}, "doc-blank")
        assert "# Computer Use Confirmations Policy" in blank_doc

    # Verify orbit / training / product_sku omission directly on native_cua_api.mjs.
    node = shutil.which("node")
    assert node is not None
    api_uri = (Path(__file__).parents[2] / "mcp/native_cua_api.mjs").as_uri()
    probe = f"""
import {{ createCuaApi }} from {json.dumps(api_uri)};
const run = (env, meta) => {{
  const written = [];
  const api = createCuaApi(async () => [], {{ env, requestMeta: meta, write: v => written.push(v), emitImage: async () => {{}} }}, 'minicode-macos', ['computer']);
  return api.rewriteDocumentation();
}};
const out = {{
  orbit: await run({{ CUA_REPL_BROWSER_ENV: 'orbit' }}, {{}}),
  training: await run({{ CUA_REPL_BROWSER_ENV: 'training' }}, {{}}),
  trainingOverride: await run({{ CUA_REPL_BROWSER_ENV: 'training' }}, {{ 'openai/confirmation_policies': {{ computer_use: 'TRAINING_OVERRIDE' }} }}),
  skuOmit: await run({{ CUA_REPL_OMIT_CONFIRMATION_POLICY: JSON.stringify({{ 'sku-omit': true }}) }}, {{ 'x-codex-turn-metadata': {{ product_sku: 'sku-omit' }} }}),
  skuKeep: await run({{ CUA_REPL_OMIT_CONFIRMATION_POLICY: JSON.stringify({{ 'sku-omit': true }}) }}, {{ 'x-codex-turn-metadata': {{ product_sku: 'sku-keep' }} }}),
}};
process.stdout.write(JSON.stringify(out));
"""
    proc = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "--eval", probe,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await proc.communicate()
    assert proc.returncode == 0, stderr.decode()
    out = json.loads(stdout.decode())
    assert "# Computer Use Confirmations Policy" not in out["orbit"]
    assert "# Computer Use Confirmations Policy" not in out["training"]
    assert "TRAINING_OVERRIDE" in out["trainingOverride"]
    assert "# Computer Use Confirmations Policy" not in out["skuOmit"]
    assert "# Computer Use Confirmations Policy" in out["skuKeep"]


# ---------------------------------------------------------------------------
# 3. H-CUA-INVENTORY-PARTIAL-FAILURE
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_dual_surface_get_state_isolates_partial_and_dual_inventory_failures():
    node = shutil.which("node")
    assert node is not None
    api_uri = (Path(__file__).parents[2] / "mcp/native_cua_api.mjs").as_uri()
    probe = f"""
import {{ createCuaApi }} from {json.dumps(api_uri)};
const setupPayload = {{ browserEnabled: true, browser: 'MiniCode Embedded Browser', targets: [{{ id: 'tab-1', type: 'page', title: 'Home', url: 'https://example.com/' }}], actions: ['get_dom'] }};
const windowPayload = [{{ window_id: '701', title: 'Notes', app_id: 'com.apple.Notes' }}];

async function runCase(surfaces, failComputer, failBrowser) {{
  const called = [];
  const written = [];
  const api = createCuaApi(
    async (method, _args, service = 'computer') => {{
      called.push([service, method]);
      if (service === 'computer' && method === 'list_windows') {{
        if (failComputer) throw new Error(failComputer);
        return windowPayload;
      }}
      if (service === 'browser' && method === 'setup') {{
        if (failBrowser) throw new Error(failBrowser);
        return setupPayload;
      }}
      throw new Error('Unexpected: ' + service + '.' + method);
    }},
    {{ env: {{}}, requestMeta: {{}}, write: v => written.push(v), emitImage: async () => {{}} }},
    'minicode-macos',
    surfaces,
  );
  const state = await api.getState();
  return {{ called, state, writtenCount: written.length }};
}}

const out = {{
  bothHealthy: await runCase(['computer', 'browser'], null, null),
  computerFails: await runCase(['computer', 'browser'], 'helper crashed', null),
  browserFails: await runCase(['computer', 'browser'], null, 'browser offline'),
  bothFail: await runCase(['computer', 'browser'], 'helper crashed', 'browser offline'),
  computerOnly: await runCase(['computer'], null, null),
  browserOnly: await runCase(['browser'], null, null),
}};
process.stdout.write(JSON.stringify(out));
"""
    proc = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "--eval", probe,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await proc.communicate()
    assert proc.returncode == 0, stderr.decode()
    out = json.loads(stdout.decode())

    assert "errors" not in out["bothHealthy"]["state"]
    assert out["bothHealthy"]["state"]["windows"][0]["window_id"] == "701"
    assert out["bothHealthy"]["state"]["browser"]["browserEnabled"] is True

    assert out["computerFails"]["state"]["windows"] == []
    assert out["computerFails"]["state"]["browser"]["browserEnabled"] is True
    assert out["computerFails"]["state"]["errors"] == ["Native apps: helper crashed"]

    assert out["browserFails"]["state"]["windows"][0]["window_id"] == "701"
    assert out["browserFails"]["state"]["browser"] is None
    assert out["browserFails"]["state"]["errors"] == ["Browsers: browser offline"]

    assert out["bothFail"]["state"]["windows"] == []
    assert out["bothFail"]["state"]["browser"] is None
    assert out["bothFail"]["state"]["errors"] == [
        "Native apps: helper crashed",
        "Browsers: browser offline",
    ]

    assert out["computerOnly"]["called"] == [["computer", "list_windows"]]
    assert out["browserOnly"]["called"] == [["browser", "setup"]]


# ---------------------------------------------------------------------------
# 4. H-CUA-BROWSER-ACTION-ERROR-SWALLOWED
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_browser_action_deny_and_host_failure_throw_visible_errors_and_allow_recovery(tmp_path, monkeypatch):
    real_http_client = httpx.AsyncClient
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        original_http = runtime.desktop.http
        mode = {"deny_click": False, "fail_click": False}

        async def custom_http(request):
            payload = json.loads(request.content) if request.content else {}
            if request.url.path == "/v1/capture" and mode["deny_click"] and payload.get("action") == "click":
                runtime.desktop.requests.append(("/v1/capture", payload))
                from backend.tests.support.browser_tool_fixture import browser_capture_result

                res = browser_capture_result(payload)
                res["decision"] = "deny"
                return httpx.Response(200, json=res)
            if request.url.path == "/v1/command" and mode["fail_click"] and payload.get("action") == "click":
                runtime.desktop.requests.append(("/v1/command", payload))
                return httpx.Response(
                    200,
                    json={
                        "ok": False,
                        "action": "click",
                        "status": "failed",
                        "error": "Element not found: #missing-button",
                    },
                )
            return await original_http(request)

        monkeypatch.setattr(runtime.desktop, "http", custom_http)
        transport = httpx.MockTransport(custom_http)
        monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: real_http_client(transport=transport, **kwargs))

        # 1) Permission deny blocks /v1/command, rejects click, sets isError=True, stops subsequent JS.
        mode["deny_click"] = True
        before_commands = [p for p, b in runtime.desktop.requests if p == "/v1/command" and b.get("action") == "click"]
        denied = runtime.submit(
            "var tab=await cua.getTab('tab-one',{browser:'iab'});"
            "await tab.click({selector:'button'});"
            "nodeRepl.write('AFTER_REJECTED_ACTION');",
            call_id="deny-click",
        )
        denied_result = await asyncio.wait_for(denied.task, 5)
        assert denied_result.is_error is True
        body = _body(denied_result)
        assert "blocked" in body.lower() and "AFTER_REJECTED_ACTION" not in body
        after_commands = [p for p, b in runtime.desktop.requests if p == "/v1/command" and b.get("action") == "click"]
        assert len(after_commands) == len(before_commands)

        # 2) Host failure rejects click, sets isError=True, preserves status & reason, stops subsequent JS.
        mode["deny_click"] = False
        mode["fail_click"] = True
        failed = runtime.submit(
            "await tab.click({selector:'#missing-button'});"
            "nodeRepl.write('AFTER_FAILED_ACTION');",
            call_id="fail-click",
        )
        failed_result = await asyncio.wait_for(failed.task, 5)
        assert failed_result.is_error is True
        failed_body = _body(failed_result)
        assert "failed" in failed_body.lower()
        assert "Element not found: #missing-button" in failed_body
        assert "AFTER_FAILED_ACTION" not in failed_body

        # 3) Explicit try/catch catches the error and subsequent getState recovers on the same tab.
        caught = runtime.submit(
            "var caughtMsg = '';"
            "try { await tab.click({selector:'#missing-button'}); } catch (e) { caughtMsg = e.message; }"
            "var recovered = await tab.getState();"
            "nodeRepl.write(JSON.stringify({caughtMsg, ok: recovered.ok}));",
            call_id="catch-and-recover",
        )
        caught_result = await asyncio.wait_for(caught.task, 5)
        assert caught_result.is_error is False, _body(caught_result)
        payload = json.loads(caught_result.content[-1]["text"])
        assert "Element not found: #missing-button" in payload["caughtMsg"]
        assert payload["ok"] is True


# ---------------------------------------------------------------------------
# 5. H-CUA-TAB-INITIAL-OBSERVATION-MISSING
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_tab_automatically_observes_ordinary_pages_and_exempts_only_three_newtab_urls(tmp_path, monkeypatch):
    real_http_client = httpx.AsyncClient
    async with _joint_runtime(tmp_path, monkeypatch) as runtime:
        runtime.desktop.targets = [
            {**_TARGET, "id": "tab-one", "title": "Docs", "url": "https://example.com/docs"},
            {**_TARGET, "id": "tab-two", "title": "Second", "url": "https://example.com/second"},
            {**_TARGET, "id": "tab-ext", "title": "Other Extension", "url": "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/panel.html"},
            {**_TARGET, "id": "tab-nt-1", "title": "New Tab", "url": "chrome://newtab"},
            {**_TARGET, "id": "tab-nt-2", "title": "New Tab", "url": "chrome://newtab/"},
            {**_TARGET, "id": "tab-nt-3", "title": "Orbit New Tab", "url": "chrome-extension://njkekoimnfiafpgdgahjjnmhckkfojea/newtab.html"},
        ]
        dom_by_tab = {
            "tab-one": "<html><body>OWNED_PAGE_READY</body></html>",
            "tab-two": "<html><body>SECOND_TAB_CONTENT</body></html>",
            "tab-ext": "<html><body>ORDINARY_EXTENSION_CONTENT</body></html>",
        }
        fail_dom_for = set()
        original_http = runtime.desktop.http

        async def custom_http(request):
            payload = json.loads(request.content) if request.content else {}
            if request.url.path == "/v1/command" and payload.get("action") == "get_dom":
                tid = payload["target_id"]
                runtime.desktop.requests.append(("/v1/command", payload))
                if tid in fail_dom_for:
                    return httpx.Response(200, json={"ok": False, "action": "get_dom", "status": "failed", "error": f"DOM unavailable for {tid}"})
                target = next(t for t in runtime.desktop.targets if t["id"] == tid)
                return httpx.Response(200, json={"ok": True, "action": "get_dom", "target": target, "value": dom_by_tab[tid]})
            return await original_http(request)

        transport = httpx.MockTransport(custom_http)
        monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: real_http_client(transport=transport, **kwargs))

        # Ordinary bind automatically emits initial DOM.
        first = runtime.submit("var t1 = await cua.getTab('tab-one', {browser:'iab'});", call_id="obs-1")
        first_res = await asyncio.wait_for(first.task, 5)
        assert not first_res.is_error, _body(first_res)
        assert "OWNED_PAGE_READY" in _body(first_res)

        # Updated page content with unchanged title/URL is observed on rebind.
        dom_by_tab["tab-one"] = "<html><body>OWNED_PAGE_UPDATED</body></html>"
        rebind = runtime.submit("var t1b = await cua.getTab('tab-one', {browser:'iab'});", call_id="obs-2")
        rebind_res = await asyncio.wait_for(rebind.task, 5)
        assert not rebind_res.is_error, _body(rebind_res)
        assert "OWNED_PAGE_UPDATED" in _body(rebind_res)

        # browser.getTab on second tab observes second tab.
        second = runtime.submit("var b = await cua.getBrowser({id:'iab'}); var t2 = await b.getTab('tab-two');", call_id="obs-3")
        second_res = await asyncio.wait_for(second.task, 5)
        assert not second_res.is_error, _body(second_res)
        assert "SECOND_TAB_CONTENT" in _body(second_res)

        # Ordinary chrome-extension:// page is NOT exempted and IS observed.
        ext = runtime.submit("var te = await cua.getTab('tab-ext', {browser:'iab'});", call_id="obs-ext")
        ext_res = await asyncio.wait_for(ext.task, 5)
        assert not ext_res.is_error, _body(ext_res)
        assert "ORDINARY_EXTENSION_CONTENT" in _body(ext_res)

        # Exact 3 newtab URLs emit metadata WITHOUT calling get_dom.
        for nt_id in ("tab-nt-1", "tab-nt-2", "tab-nt-3"):
            dom_before = [b for p, b in runtime.desktop.requests if p == "/v1/command" and b.get("action") == "get_dom"]
            nt = runtime.submit(f"await cua.getTab({json.dumps(nt_id)}, {{browser:'iab'}});", call_id=f"obs-{nt_id}")
            nt_res = await asyncio.wait_for(nt.task, 5)
            assert not nt_res.is_error, _body(nt_res)
            dom_after = [b for p, b in runtime.desktop.requests if p == "/v1/command" and b.get("action") == "get_dom"]
            assert len(dom_after) == len(dom_before), f"{nt_id} should not trigger get_dom"
            assert nt_id in _body(nt_res)

        # Observation failure fails getTab visibly and stops subsequent JS.
        fail_dom_for.add("tab-one")
        broken = runtime.submit(
            "await cua.getTab('tab-one', {browser:'iab'});"
            "nodeRepl.write('BIND_COMPLETED');",
            call_id="obs-fail",
        )
        broken_res = await asyncio.wait_for(broken.task, 5)
        assert broken_res.is_error is True
        broken_body = _body(broken_res)
        assert "DOM unavailable for tab-one" in broken_body
        assert "BIND_COMPLETED" not in broken_body
