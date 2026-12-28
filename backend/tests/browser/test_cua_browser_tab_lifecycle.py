"""Regression tests for H-CUA-BROWSER-TAB-LIFECYCLE-MISSING."""
from __future__ import annotations

import asyncio
import json
import shutil
from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from backend.tests.browser.test_cua_browser_runtime_contract import (
    _DesktopOperation,
    _PNG,
    _TARGET,
)
from backend.tools.browser_control_tool import BrowserControlTool
from backend.tools.browser_support import _navigation_policy_error, _resolved_navigation_url
from backend.tools.embedded_browser_service import validate_browser_input


class _LifecycleDesktopHost:
    def __init__(
        self,
        *,
        browser_enabled: bool = True,
        browser_type: str = "iab",
        api_support_overrides: dict[str, bool] | None = None,
        disabled_member_ids: list[str] | None = None,
        denied_urls: set[str] | None = None,
        fail_close_ids: set[str] | None = None,
        initial_targets: list[dict] | None = None,
    ):
        self.browser_enabled = browser_enabled
        self.browser_type = browser_type
        self.api_support_overrides = dict(api_support_overrides or {})
        self.disabled_member_ids = list(disabled_member_ids or [])
        self.denied_urls = set(denied_urls or set())
        self.fail_close_ids = set(fail_close_ids or set())
        self.requests: list[tuple[str, dict]] = []
        self.operations: dict[str, _DesktopOperation] = {}
        self.releases: list[dict] = []
        self._next_id = 1
        self.targets: list[dict] = list(initial_targets) if initial_targets is not None else [
            {**_TARGET, "id": "tab-a", "title": "First existing", "url": "https://a.example/", "active": True},
            {**_TARGET, "id": "tab-b", "title": "Second existing", "url": "https://b.example/", "active": False},
        ]

    async def http(self, request):
        from backend.tests.support.browser_tool_fixture import browser_capture_result

        payload = json.loads(request.content) if request.content else {}
        path = request.url.path
        self.requests.append((path, payload))
        if path == "/v1/health":
            return httpx.Response(200, json={"browserEnabled": self.browser_enabled, "browser": "MiniCode Embedded Browser"})
        if path == "/v1/capture":
            action = payload.get("action")
            if action == "close_tab":
                tid = payload.get("target_id")
                if not any(t["id"] == tid for t in self.targets):
                    return httpx.Response(400, json={"ok": False, "error": f"No embedded browser tab is available: {tid}"})
            if action in {"navigate", "create_tab"} and payload.get("url") in self.denied_urls:
                return httpx.Response(200, json=browser_capture_result(payload, decision="deny"))
            return httpx.Response(200, json=browser_capture_result(payload))
        if path == "/v1/session-control":
            self.releases.append(payload)
            return httpx.Response(200, json={"ok": True})
        if path == "/v1/operation":
            op = self.operations[payload["operation_id"]]
            return httpx.Response(200, json={"ok": True, "cleanup_receipt": op.receipt(completed=True)})
        assert path == "/v1/command"
        op = _DesktopOperation(payload)
        self.operations[payload["operation_id"]] = op
        action = payload["action"]
        base = {"ok": True, "action": action, "cleanup_receipt": op.receipt(completed=True)}
        if action in {"discover", "list_targets"}:
            res = {
                **base,
                "browser": "MiniCode Embedded Browser",
                "browserType": self.browser_type,
                "targets": [dict(t) for t in self.targets],
            }
            if self.api_support_overrides:
                res["apiSupportOverrides"] = dict(self.api_support_overrides)
            if self.disabled_member_ids:
                res["disabledMemberIds"] = list(self.disabled_member_ids)
            return httpx.Response(200, json=res)
        if action == "create_tab":
            new_id = f"agent_created_{self._next_id}"
            self._next_id += 1
            url = str(payload.get("url") or "about:blank")
            target = {
                **_TARGET,
                "id": new_id,
                "title": "about:blank" if url == "about:blank" else f"Page {url}",
                "url": url,
                "active": False,
            }
            self.targets.append(target)
            return httpx.Response(200, json={**base, "target": dict(target)})
        if action == "close_tab":
            tid = payload.get("target_id")
            if tid in self.fail_close_ids:
                return httpx.Response(403, json={"ok": False, "status": "blocked", "error": f"Host denied close_tab for {tid}"})
            match = next((t for t in self.targets if t["id"] == tid), None)
            if match is None:
                return httpx.Response(404, json={"ok": False, "error": f"Tab {tid} is already closed"})
            self.targets = [t for t in self.targets if t["id"] != tid]
            return httpx.Response(200, json={**base, "target": dict(match), "closed": True})
        if action == "navigate":
            tid = payload.get("target_id")
            match = next((t for t in self.targets if t["id"] == tid), None)
            if match is None:
                return httpx.Response(404, json={"ok": False, "error": f"Tab {tid} not found"})
            url = str(payload.get("url") or "about:blank")
            match["url"] = url
            match["title"] = f"Loaded {url}"
            return httpx.Response(200, json={**base, "target": dict(match)})
        match = next((t for t in self.targets if t["id"] == payload.get("target_id")), None)
        if match is None:
            return httpx.Response(404, json={"ok": False, "error": f"Tab {payload.get('target_id')} not found"})
        if action == "screenshot":
            return httpx.Response(200, json={**base, "target": dict(match), "data": _PNG, "mimeType": "image/png", "width": 1, "height": 1})
        return httpx.Response(200, json={**base, "target": dict(match), "value": f"dom:{match['id']}:{match['url']}"})


@asynccontextmanager
async def _lifecycle_runtime(monkeypatch, tmp_path, host: _LifecycleDesktopHost, *, extra_env: dict[str, str] | None = None):
    from backend.agent.environment_selection import (
        EnvironmentConfig,
        EnvironmentConfigState,
        ThreadEnvironmentDefaults,
        ThreadEnvironments,
        TurnEnvironmentRequest,
        TurnEnvironmentSelection,
    )
    from backend.agent.final_tool_request import FinalExecutableToolRequest
    from backend.agent.run_context import RunContext
    from backend.environments import EnvironmentManager
    from backend.llm.base import ToolCallEvent
    from backend.mcp.cua_browser_invocation import CuaBrowserInvocation
    from backend.mcp.cua_repl import CuaReplMCPClient
    from backend.mcp.manager import MCPServerConfig
    from backend.mcp.node_repl import _SERVER
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.sandbox.policy import PermissionProfile
    from backend.workspace.executor_local import LocalExecutionEnvironmentBackend

    tmp_path.mkdir(parents=True, exist_ok=True)
    node = shutil.which("node")
    assert node, "node is required for CUA browser lifecycle tests"
    with monkeypatch.context() as mp:
        actual_http_client = httpx.AsyncClient
        transport = httpx.MockTransport(host.http)
        mp.setattr(httpx, "AsyncClient", lambda **kwargs: actual_http_client(transport=transport, **kwargs))
        mp.setenv("MINICODE_EMBEDDED_BROWSER_ENDPOINT", "http://127.0.0.1:43998")
        mp.setenv("MINICODE_EMBEDDED_BROWSER_TOKEN", "lifecycle-token")
        mp.setattr("backend.tools.browser_support.assess_network_url", lambda url: SimpleNamespace(allowed=True, reason=""))

        api = (Path(__file__).parents[2] / "mcp/native_cua_api.mjs").as_uri()
        extension = (
            "globalThis.__minicodeNodeReplExtension=()=>({workerData:"
            + json.dumps({"apiModule": api, "implementation": "minicode-macos", "enabledSurfaces": ["browser"]})
            + ",initialize:async()=>{},acceptResponse:()=>false,"
            "request:async()=>{throw new Error('No native app in browser-only lifecycle fixture')},"
            "retireKernel:async()=>{},close:async()=>{},"
            "callTool:async name=>name.startsWith('__minicode_close_cua_')?{content:[],isError:false,structuredContent:{closed:true}}:undefined});\n"
        )
        entry = tmp_path / "lifecycle-cua-supervisor.mjs"
        entry.write_text(extension + _SERVER, encoding="utf-8")

        backend = LocalExecutionEnvironmentBackend()
        environments = EnvironmentManager(tmp_path, local_backend=backend)
        configuration = EnvironmentConfig(PermissionProfile.disabled(), (tmp_path.as_uri(),), sandbox_mode="danger-full-access")

        async def resolve(_selection, config, _environment, _info):
            return config

        thread = ThreadEnvironments(environments, ThreadEnvironmentDefaults(configuration, "disabled"), resolve_config=resolve)
        await thread.update_selections([
            TurnEnvironmentSelection.from_request(
                TurnEnvironmentRequest("local", tmp_path.as_uri(), (tmp_path.as_uri(),), EnvironmentConfigState.ready(configuration))
            )
        ])
        snapshot = await thread.snapshot()
        attachment = snapshot.primary()
        env = {"MINICODE_CUA_PROVIDER": "minicode-native", "CUA_REPL_ENABLED_SURFACES": "browser", **(extra_env or {})}
        client = CuaReplMCPClient(
            MCPServerConfig("cua_repl", command=node, args=["--expose-internals", str(entry)], env=env),
            attachment,
            None,
            on_disconnect=None,
            on_tools_changed=None,
        )
        run = RunContext()

        async def run_js(code: str, *, call_id: str = "call-1"):
            arguments = {"code": code, "timeout_ms": 15000}
            prepared = object()
            final = replace(
                FinalExecutableToolRequest.freeze(ToolCallEvent(id=call_id, name="mcp__cua_repl__js", arguments=arguments)),
                prepared_tool=prepared,
            )
            context = ToolExecutionContext(
                permission=PermissionContext(),
                conversation_id="conv-life",
                turn_id="turn-life",
                tool_call_id=call_id,
                metadata={"window_instance_id": "win-life"},
                window_binding_token="bind-life",
                run_context=run,
                final_tool_request=final,
                turn_environment=attachment,
                pending_cleanup_tasks=run.lifecycle_cleanup_tasks,
            )
            broker = CuaBrowserInvocation(prepared, context, arguments)
            owner = {
                "conversation_id": context.conversation_id,
                "turn_id": context.turn_id,
                "cancel_event": None,
                "_cua_browser_invocation": broker,
            }
            result = await client.call_tool("js", arguments, request_owner=owner)
            return result, broker

        await client.connect()
        try:
            yield SimpleNamespace(run_js=run_js, client=client, host=host, run=run)
        finally:
            try:
                if run.browser_execution is not None:
                    await run.browser_execution.finish_after(())
            finally:
                await client.close_thread()
                await snapshot.aclose()


def _text_payload(result) -> str:
    content = getattr(result, "content", "")
    if isinstance(content, list):
        return "\n".join(item.get("text", "") for item in content if isinstance(item, dict))
    return str(content or "")


@pytest.mark.asyncio
async def test_cua_create_browser_tab_preserves_existing_tabs_and_defaults_blank(monkeypatch, tmp_path):
    host = _LifecycleDesktopHost()
    async with _lifecycle_runtime(monkeypatch, tmp_path, host) as rt:
        res1, broker1 = await rt.run_js(
            """
            const created = await cua.createBrowserTab('iab', 'https://new.example/page');
            const blank = await cua.createBrowserTab('iab');
            const browser = await cua.getBrowser({ id: 'iab' });
            const selected = await browser.tabs.selected();
            const silentTab = await browser.tabs.new();
            const all = await browser.tabs.list();
            nodeRepl.write(JSON.stringify({
              marker: 'LIFECYCLE_OK',
              createdId: created.id,
              blankId: blank.id,
              silentId: silentTab.id,
              selectedId: selected?.id,
              tabActivateType: typeof created.activate,
              tabCloseType: typeof created.close,
              tabGotoType: typeof created.goto,
              allIds: all.map(t => t.id),
            }));
            """,
            call_id="call-create",
        )
        assert not res1.is_error, _text_payload(res1)
        assert broker1.result_meta == {
            "codex/toolSurface": {
                "kind": "browserUse",
                "backend": "iab",
                "screenshot": {"pageUrl": "https://new.example/page"},
            },
            "browser_use": {"url": "https://new.example/page"},
        }
        text = _text_payload(res1)
        assert "LIFECYCLE_OK" in text
        assert "dom:agent_created_1:https://new.example/page" in text
        assert "dom:agent_created_2:about:blank" in text
        # Existing tabs tab-a and tab-b remained untouched with original URLs & titles.
        assert [(t["id"], t["url"]) for t in host.targets] == [
            ("tab-a", "https://a.example/"),
            ("tab-b", "https://b.example/"),
            ("agent_created_1", "https://new.example/page"),
            ("agent_created_2", "about:blank"),
            ("agent_created_3", "about:blank"),
        ]
        # browser.tabs.new() did NOT emit get_dom for agent_created_3.
        assert "dom:agent_created_3:" not in text
        assert '"tabActivateType":"undefined"' in text
        assert '"selectedId":"tab-a"' in text

        # When no tab is active, browser.tabs.selected() returns undefined.
        for t in host.targets:
            t["active"] = False
        res2, _ = await rt.run_js(
            """
            const browser = await cua.getBrowser('iab');
            const sel = await browser.tabs.selected();
            nodeRepl.write(JSON.stringify({ selectedIsUndefined: sel === undefined }));
            """,
            call_id="call-selected-none",
        )
        assert not res2.is_error, _text_payload(res2)
        assert '"selectedIsUndefined":true' in _text_payload(res2)


@pytest.mark.asyncio
async def test_cua_tab_close_exact_and_failure_stops_subsequent_js(monkeypatch, tmp_path):
    host = _LifecycleDesktopHost(fail_close_ids={"tab-b"})
    async with _lifecycle_runtime(monkeypatch, tmp_path, host) as rt:
        # 1) Exact close of newly created tab leaves tab-a and tab-b intact.
        res1, _ = await rt.run_js(
            """
            const tab = await cua.createBrowserTab('iab', 'https://temp.example/');
            await tab.close();
            nodeRepl.write({ closedId: tab.id });
            """,
            call_id="call-close-ok",
        )
        assert not res1.is_error, _text_payload(res1)
        assert [t["id"] for t in host.targets] == ["tab-a", "tab-b"]

        # 2) Closing an already-closed tab throws and stops subsequent JS statements.
        res2, _ = await rt.run_js(
            """
            const tab = await cua.createBrowserTab('iab');
            await tab.close();
            await tab.close();
            nodeRepl.write('MUST_NOT_RUN_AFTER_DOUBLE_CLOSE');
            """,
            call_id="call-close-twice",
        )
        assert res2.is_error is True
        text2 = _text_payload(res2)
        assert "MUST_NOT_RUN_AFTER_DOUBLE_CLOSE" not in text2

        # 3) Host-denied close_tab throws and stops subsequent JS statements, leaving tab-b intact.
        res3, _ = await rt.run_js(
            """
            const tabB = await cua.getTab('tab-b', { browser: 'iab' });
            await tabB.close();
            nodeRepl.write('MUST_NOT_RUN_AFTER_DENIED_CLOSE');
            """,
            call_id="call-close-denied",
        )
        assert res3.is_error is True
        text3 = _text_payload(res3)
        assert "MUST_NOT_RUN_AFTER_DENIED_CLOSE" not in text3
        assert "Host denied close_tab for tab-b" in text3
        assert [t["id"] for t in host.targets] == ["tab-a", "tab-b"]


@pytest.mark.asyncio
async def test_cua_capability_gating_mcpapps_overrides_disabled_and_window_options(monkeypatch, tmp_path):
    # 1) browserEnabled=False rejects createBrowserTab without creating any tab.
    disabled_host = _LifecycleDesktopHost(browser_enabled=False)
    async with _lifecycle_runtime(monkeypatch, tmp_path / "disabled", disabled_host) as rt:
        res, _ = await rt.run_js("await cua.createBrowserTab('iab', 'https://a.example/');", call_id="c-disabled")
        assert res.is_error is True
        assert "disabled" in _text_payload(res).lower()
        assert not any(p == "/v1/command" and body.get("action") == "create_tab" for p, body in disabled_host.requests)

    # 2) mcpapps hides Tabs.new, Tabs.selected, Tab.goto, Tab.close and blocks createBrowserTab/execute.
    mcpapps_host = _LifecycleDesktopHost(browser_type="mcpapps")
    async with _lifecycle_runtime(monkeypatch, tmp_path / "mcpapps", mcpapps_host) as rt:
        res, _ = await rt.run_js(
            """
            const browser = await cua.getBrowser('iab');
            const tab = await cua.getTab('tab-a', { browser: 'iab' });
            let createErr = '';
            try { await cua.createBrowserTab('iab', 'https://a.example/'); } catch (e) { createErr = e.message; }
            let execErr = '';
            try { await browser.execute({ action: 'create_tab' }); } catch (e) { execErr = e.message; }
            nodeRepl.write(JSON.stringify({
              tabsNew: typeof browser.tabs.new,
              tabsSelected: typeof browser.tabs.selected,
              tabClose: typeof tab.close,
              tabGoto: typeof tab.goto,
              tabActivate: typeof tab.activate,
              createErr,
              execErr,
            }));
            """,
            call_id="c-mcpapps",
        )
        assert not res.is_error, _text_payload(res)
        text = _text_payload(res)
        assert '"tabsNew":"undefined"' in text
        assert '"tabsSelected":"undefined"' in text
        assert '"tabClose":"undefined"' in text
        assert '"tabGoto":"undefined"' in text
        assert '"tabActivate":"undefined"' in text
        assert "does not support creating tabs" in text
        assert "does not expose action: create_tab" in text
        assert not any(p == "/v1/command" and body.get("action") == "create_tab" for p, body in mcpapps_host.requests)

    # 3) apiSupportOverrides & global disabledMemberIds precedence.
    override_host = _LifecycleDesktopHost(
        browser_type="iab",
        api_support_overrides={"Tabs.new": True, "Tab.close": False},
        disabled_member_ids=["Tabs.new"],
    )
    async with _lifecycle_runtime(monkeypatch, tmp_path / "override", override_host) as rt:
        res, _ = await rt.run_js(
            """
            const browser = await cua.getBrowser('iab');
            const tab = await cua.getTab('tab-a', { browser: 'iab' });
            nodeRepl.write(JSON.stringify({
              tabsNew: typeof browser.tabs.new,
              tabClose: typeof tab.close,
              tabsSelected: typeof browser.tabs.selected,
            }));
            """,
            call_id="c-override",
        )
        assert not res.is_error, _text_payload(res)
        text = _text_payload(res)
        # Global disabledMemberIds wins over apiSupportOverrides.Tabs.new=True.
        assert '"tabsNew":"undefined"' in text
        assert '"tabClose":"undefined"' in text
        assert '"tabsSelected":"function"' in text

    # 4) Window/sessionName/visible options rejected BEFORE any create_tab host call,
    #    and failed navigation on denied URL cleans up the blank tab without leaking.
    opts_host = _LifecycleDesktopHost(denied_urls={"https://denied.example/secret"})
    async with _lifecycle_runtime(monkeypatch, tmp_path / "opts", opts_host) as rt:
        res, _ = await rt.run_js(
            """
            const errors = [];
            for (const opts of [{ window: 'new' }, { sessionName: 's1' }, { visible: false }]) {
              try {
                await cua.createBrowserTab('iab', 'https://a.example/', opts);
              } catch (e) {
                errors.push(e.message);
              }
            }
            nodeRepl.write({ errors });
            """,
            call_id="c-opts",
        )
        assert not res.is_error, _text_payload(res)
        text = _text_payload(res)
        assert "does not support window selection" in text
        assert "does not support sessionName selection" in text
        assert "does not support visible window options" in text
        assert not any(p == "/v1/command" and body.get("action") == "create_tab" for p, body in opts_host.requests)

        # Denied URL during createBrowserTab propagates error AND cleans up the newly created blank tab.
        res_denied, _ = await rt.run_js(
            """
            await cua.createBrowserTab('iab', 'https://denied.example/secret');
            nodeRepl.write('MUST_NOT_RUN');
            """,
            call_id="c-denied-nav",
        )
        assert res_denied.is_error is True
        assert "MUST_NOT_RUN" not in _text_payload(res_denied)
        assert [t["id"] for t in opts_host.targets] == ["tab-a", "tab-b"]


@pytest.mark.asyncio
async def test_browser_control_tool_validates_and_rejects_cdp_for_tab_lifecycle():
    assert validate_browser_input({"action": "create_tab"}) == ""
    assert validate_browser_input({"action": "create_tab", "url": "about:blank"}) == ""
    assert validate_browser_input({"action": "create_tab", "url": "https://example.com"}) == ""
    assert validate_browser_input({"action": "create_tab", "url": "index.html"}) == ""
    assert "does not accept target_id" in validate_browser_input({"action": "create_tab", "target_id": "tab-a"})
    assert "about:blank" in validate_browser_input({"action": "create_tab", "url": "javascript:alert(1)"})
    assert validate_browser_input({"action": "close_tab", "target_id": "tab-a"}) == ""
    assert "requires the original embedded target_id" in validate_browser_input({"action": "close_tab"})
    assert validate_browser_input({"action": "navigate", "url": "about:blank"}) == ""

    assert await _resolved_navigation_url("about:blank", None) == ("about:blank", "")
    assert await _navigation_policy_error("about:blank", None) == ""

    tool = BrowserControlTool()
    for action in ("create_tab", "close_tab"):
        args = {"action": action} if action == "create_tab" else {"action": action, "target_id": "tab-a"}
        result = await tool._execute(args, context=None)
        assert result.is_error is True
        assert f"{action} requires the configured embedded browser" in result.content
