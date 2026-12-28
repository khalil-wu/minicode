"""Actual production selection, agent catalog and SDK; desktop HTTP replies are fixtures.

Each case starts a fresh interpreter with a real isolated MiniCode state root.
No CUA declaration, extension, receiver, catalog or prepared proxy is substituted.
Stock computer cases install the shipped plugin through the real PluginManager.
"""
from __future__ import annotations

import asyncio
from contextlib import aclosing
from dataclasses import replace
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
from unittest.mock import patch

import pytest


ROOT = Path(__file__).resolve().parents[3]
PLUGIN_ID = "computer-use@minicode-bundled"
COMPUTER_CASES = {"stock_union", "stock_computer", "manual_computer"}
CASES = ("default_browser", "default_code_mode", "stock_union", "stock_computer", "disabled_plugin", "disabled_server",
    "browser_disabled", "bridge_unavailable", "policy_deny", "strict_policy", "manual_browser",
    "manual_computer", "ordinary_canonical",
    "cua_unavailable", "native_js_disabled")


def _native_available():
    if sys.platform == "win32":
        return True
    architecture = {"arm64": "aarch64", "x86_64": "x86_64"}.get(platform.machine())
    return sys.platform == "darwin" and architecture is not None and (
        ROOT / "backend/mcp/resources" / (architecture + "-apple-darwin") / "cua-macos").is_file()


@pytest.mark.parametrize("case", CASES)
def test_production_cua_selection_catalog_and_sdk(tmp_path, case):
    if case in COMPUTER_CASES and not _native_available():
        pytest.skip("The actual receiving computer implementation is unavailable")
    state = tmp_path / "state"
    state.mkdir()
    environment = {**os.environ, "MINICODE_STATE_ROOT": str(state), "MINICODE_MANAGED_SETTINGS_DIR": str(state / "managed"),
        "MINICODE_REQUIREMENTS_FILE": str(state / "requirements.toml")}
    environment.pop("MINICODE_PLUGINS_DIR", None)
    completed = subprocess.run([sys.executable, str(Path(__file__).resolve()), "--production-worker", case, str(tmp_path)],
        cwd=ROOT, env=environment, capture_output=True, text=True, timeout=50)
    assert completed.returncode == 0, completed.stdout + completed.stderr
    evidence = json.loads(completed.stdout)
    assert evidence["case"] == case and evidence["closed_processes"] == 0
    target = os.environ.get("MINICODE_CUA_PRODUCTION_EVIDENCE")
    if target:
        path = Path(target) / (case + ".local.json")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _names(schemas):
    names = []
    for schema in schemas or ():
        if schema.get("type") == "namespace":
            names.extend(_names(schema.get("tools", ())))
        else:
            names.append(schema.get("function", schema).get("name"))
    return names


async def _production_worker(case, directory):
    import httpx
    from mcp.shared.message import SessionMessage
    import psutil

    from backend.agent.environment_selection import EnvironmentConfig, EnvironmentConfigState, TurnEnvironmentRequest
    from backend.agent.run_context import RunContext
    from backend.agent.runtime import AgentRuntime
    from backend.artifact.store import ArtifactStore
    from backend.config import AgentSettings, AppConfig, LLMSettings, load_config_layer_stack
    from backend.environments import EnvironmentManager
    from backend.feature_flags import FeatureFlags
    from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
    from backend.mcp import executor_stdio
    from backend.mcp.cua_repl import CuaReplMCPClient, SOURCE_PREFIX
    from backend.mcp.cua_selection import SOURCE
    from backend.mcp.manager import MCPServerManager
    from backend.mcp.node_repl import NodeReplMCPClient
    from backend.mcp.registry import MCPToolProxy
    from backend.permissions.context import PermissionContext
    from backend.plugins.manager import PluginManager
    from backend.sandbox.policy import PermissionProfile
    from backend.sdk import create_session
    from backend.services.tool_registry_factory import build_tool_registry
    from backend.tests.browser.test_cua_browser_runtime_contract import _Desktop, _PNG, _Wire
    from backend.tools.tool_search import DeferredToolCatalog

    from backend.workspace.executor_local import LocalExecutionEnvironmentBackend

    state, workspace = directory / "state", directory / "workspace"
    workspace.mkdir()
    managed = state / "managed"
    managed.mkdir()
    settings_path = state / "settings.json"
    settings = {"feature_flags": {"plugins": True, "executor_capability_discovery": False, "memories": False}}
    settings_path.write_text(json.dumps(settings), encoding="utf-8")
    if case in {"stock_union", "stock_computer", "disabled_plugin", "disabled_server"}:
        installation = await PluginManager(config_stack=load_config_layer_stack(cwd=workspace,
            managed_settings_dir=managed)).install_local(ROOT / "backend/plugins/bundled/computer-use",
                marketplace="minicode-bundled", settings_file=settings_path)
        assert installation["imported"]["id"] == PLUGIN_ID, installation
        installed_root = Path(installation["imported"]["path"])
        for relative in (".minicode-plugin/plugin.json", "skills/computer-use/SKILL.md"):
            assert (installed_root / relative).read_bytes() == (ROOT / "backend/plugins/bundled/computer-use" / relative).read_bytes()
        settings = json.loads(settings_path.read_text())
        if case == "disabled_plugin":
            settings["plugins"][PLUGIN_ID]["enabled"] = False
        if case == "disabled_server":
            settings["plugins"][PLUGIN_ID]["mcp_servers"] = {"cua_repl": {"enabled": False}}
        settings_path.write_text(json.dumps(settings), encoding="utf-8")
    if case == "policy_deny":
        (managed / "managed-settings.json").write_text(json.dumps({"denied_mcp_servers": [{"name": "cua_repl"}]}))
    if case == "strict_policy":
        (managed / "managed-settings.json").write_text(json.dumps({"strict_plugin_only_customization": ["mcp"]}))
    if case in {"manual_browser", "manual_computer", "ordinary_canonical", "native_js_disabled"}:
        declaration = {"transport": "stdio", "command": "node", "args": [], "env": {"MINICODE_CUA_PROVIDER": "minicode-native",
            "CUA_REPL_ENABLED_SURFACES": "computer" if case == "manual_computer" else "browser"}}
        if case == "ordinary_canonical":
            declaration = {"transport": "stdio", "command": "unused-ordinary-server", "auto_start": False}
        if case == "native_js_disabled":
            declaration["disabled_tools"] = ["js"]
        (state / "mcp.json").write_text(json.dumps({"servers": {"cua_repl": declaration}}))
    if case == "cua_unavailable":
        os.environ["MINICODE_EDITOR_NODE"] = str(directory / "unavailable-node")
    browser_enabled = case not in {"stock_computer", "browser_disabled"}
    if case != "bridge_unavailable":
        os.environ["MINICODE_EMBEDDED_BROWSER_ENDPOINT"] = "http://127.0.0.1:43123"
        os.environ["MINICODE_EMBEDDED_BROWSER_TOKEN"] = "joint-desktop-token"
    else:
        os.environ.pop("MINICODE_EMBEDDED_BROWSER_ENDPOINT", None)
        os.environ.pop("MINICODE_EMBEDDED_BROWSER_TOKEN", None)

    desktop, wire, host_owners, process_starts = _Desktop(), _Wire(), [], []
    real_http_client = httpx.AsyncClient
    original_messages = executor_stdio._ProcessReader.messages
    original_capture = NodeReplMCPClient._capture_process
    original_host = CuaReplMCPClient._request_cua_browser_host

    async def http(request):
        if request.url.path == "/v1/health":
            desktop.requests.append((request.url.path, {}))
            assert request.headers["authorization"] == "Bearer joint-desktop-token"
            return httpx.Response(200, json={"ok": True, "browser": "MiniCode Embedded Browser", "browserEnabled": browser_enabled})
        return await desktop.http(request)

    async def receive(reader):
        async for message in original_messages(reader):
            if isinstance(message, SessionMessage):
                wire.record("stdout", message.message.model_dump(by_alias=True, exclude_none=True))
            yield message

    def capture(client, process):
        original_capture(client, process)
        actual_write = process.write

        async def write(data, **kwargs):
            result = await actual_write(data, **kwargs)
            if result == "accepted":
                wire.record("stdin", json.loads(data))
            return result

        process.write = write

    async def host(client, params, cancellation):
        owner = client._session._request_owners[params["relatedRequestId"]]
        broker = owner["_cua_browser_invocation"]
        assert broker.final_request.prepared_tool is broker.prepared_tool
        assert broker.final_request.tool_call_id == broker.context.tool_call_id
        assert isinstance(broker.prepared_tool, MCPToolProxy) and broker.prepared_tool._client is client
        assert broker.context.window_binding_token == "production-binding"
        assert broker.context.metadata["window_instance_id"] == "production-window"
        host_owners.append({"related_request_id": params["relatedRequestId"], "tool_call_id": broker.final_request.tool_call_id,
            "turn_id": broker.context.turn_id, "digest": broker.final_request.digest, "method": params["method"]})
        return await original_host(client, params, cancellation)

    def audit(event, args):
        if event == "subprocess.Popen":
            process_starts.append(str(args[0]))

    sys.addaudithook(audit)
    stack = load_config_layer_stack(cwd=workspace, managed_settings_dir=managed, requirements_path=state / "requirements.toml")
    flags = FeatureFlags(settings["feature_flags"])
    configuration = EnvironmentConfig(PermissionProfile.disabled(), (workspace.as_uri(),), sandbox_mode="danger-full-access")
    backend = LocalExecutionEnvironmentBackend()
    environments = EnvironmentManager(directory / "environments", local_backend=backend)
    agent = AgentRuntime(metrics_file=directory / "metrics.jsonl", enable_lease_heartbeat=False)
    artifacts = ArtifactStore(storage_dir=directory / "artifacts")
    source = MCPServerManager(config_path=state / "mcp.json", workspace_root=workspace,
        managed_settings_dir=managed, requirements_path=state / "requirements.toml", feature_flags=flags)
    config = AppConfig(llm=LLMSettings(api_key=""), agent=AgentSettings(code_mode_only=case == "default_code_mode", max_iterations=4),
        feature_flags=flags, config_layer_stack=stack)
    run = RunContext(agent_runtime=agent, mcp_manager=source, window_binding_token="production-binding")
    session_metadata = {"conversation_id": "production-thread", "window_instance_id": "production-window"}
    registry = build_tool_registry(artifacts, workspace_root=workspace, config=config, mcp_manager=source)
    assert registry.get_tool("browser_control") is None
    snapshots, clients = [], []
    browser_cases = {"default_browser", "default_code_mode", "stock_union", "disabled_plugin", "manual_browser"}
    computer_cases = {"stock_union", "stock_computer", "manual_computer"}

    class Model(LLMAdapter):
        calls = 0

        async def simple_chat(self, messages, **kwargs):
            raise AssertionError("No auxiliary model request expected")

        async def stream_chat(self, messages, tools=None, metadata=None):
            manager = run.mcp_manager
            active_registry, policy = run.active_tool_registry, run.toolset_policy
            selected = run.environment_capabilities.runtime.cua_repl_config
            client = manager.get_client("cua_repl")
            snapshots.append({"direct": _names(tools), "code_mode_only": policy.code_mode_only,
                "deferred": [entry.name for entry in DeferredToolCatalog(active_registry, toolset_policy=policy,
                    permission_context=PermissionContext(mode="bypass")).entries()],
                "nested": [view.name for view in active_registry.build_schema_views(toolset_policy=replace(policy, nested_surface=True),
                    permission_context=PermissionContext(mode="bypass"), materialize_schema=False) if view.direct and view.schema_available],
                "selected": None if selected is None else {"source": selected.source, "env": selected.env,
                    "enabled": selected.enabled, "plugin_id": selected.plugin_id, "config_path": selected.config_path},
                "client_ready": client is not None})
            if client is not None and client not in clients:
                clients.append(client)
            if self.calls == 0 and client is not None and case != "native_js_disabled":
                self.calls += 1
                code = ("var state=await cua.getState();nodeRepl.write(JSON.stringify({stateKeys:Object.keys(state),computer:typeof cua.getApp,browser:typeof cua.getTab}))"
                    if case in browser_cases - {"stock_union"} else
                    "nodeRepl.write(JSON.stringify({computer:typeof cua.getApp,browser:typeof cua.getTab}))")
                yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent(id="production-surface",
                    name="mcp__cua_repl__js", arguments={"code": code, "title": "检查可用界面"})])
            elif self.calls == 1 and case in browser_cases:
                self.calls += 1
                yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent(id="production-screenshot",
                    name="mcp__cua_repl__js", arguments={"code": "var tab=await cua.getTab('tab-one',{browser:'iab'});var image=await tab.screenshot();nodeRepl.write(JSON.stringify({id:image.target.id,width:image.width,height:image.height}))",
                        "title": "检查当前网页"})])
            else:
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Production registration observed.", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE)

    async def approve(_call_id):
        return {"action": "approve"}

    session = create_session(session_id="production-thread", workspace_root=workspace, config=config, llm=Model(),
        artifact_store=artifacts, tool_registry=registry, run_context=run, environment_manager=environments,
        permission_context=PermissionContext(mode="bypass"), approval_handler=approve,
        environment_requests=(TurnEnvironmentRequest("local", workspace.as_uri(), (workspace.as_uri(),),
            EnvironmentConfigState.ready(configuration)),),
        metadata=session_metadata)
    try:
        with patch.object(httpx, "AsyncClient", lambda **kwargs: real_http_client(transport=httpx.MockTransport(http), **kwargs)), \
                patch.object(executor_stdio._ProcessReader, "messages", receive), \
                patch.object(NodeReplMCPClient, "_capture_process", capture), \
                patch.object(CuaReplMCPClient, "_request_cua_browser_host", host):
            async with aclosing(session.query("Inspect the available surfaces and current webpage.")) as stream:
                events = [event async for event in stream]
            errors = [event.data for event in events if event.type == "error"]
            assert not errors, errors
            assert any(event.type == "done" and event.data["status"] == "completed" for event in events)
            assert snapshots
            first = snapshots[0]
            for snapshot in snapshots:
                assert "browser_control" not in snapshot["direct"] + snapshot["deferred"] + snapshot["nested"], snapshot
            selected = first["selected"]
            if case in {"default_browser", "default_code_mode", "disabled_plugin"}:
                assert selected["source"] == SOURCE and selected["plugin_id"] is None and selected["env"]["CUA_REPL_ENABLED_SURFACES"] == "browser"
            if case == "default_code_mode":
                assert first["code_mode_only"] and "mcp__cua_repl__js" in first["direct"], first
            if case == "stock_union":
                assert selected["source"] == "plugin:" + PLUGIN_ID and selected["plugin_id"] == PLUGIN_ID
                assert selected["env"]["CUA_REPL_ENABLED_SURFACES"] == "computer,browser"
            if case in {"stock_computer", "disabled_server"}:
                assert selected["env"]["CUA_REPL_ENABLED_SURFACES"] == "computer"
                assert selected["enabled"] == (case == "stock_computer")
            if case in {"manual_browser", "manual_computer"}:
                assert selected["source"] == "user" and selected["plugin_id"] is None
                assert selected["env"]["CUA_REPL_ENABLED_SURFACES"] == ("browser" if case == "manual_browser" else "computer")
            if case in {"browser_disabled", "bridge_unavailable", "strict_policy", "ordinary_canonical"}:
                assert selected is None
            if case == "policy_deny":
                assert selected is not None and not selected["enabled"] and not first["client_ready"]
            if case == "cua_unavailable":
                assert selected is not None and selected["enabled"] and not first["client_ready"]
            if case == "native_js_disabled":
                assert selected["source"] == "user" and first["client_ready"]
                assert "mcp__cua_repl__js" not in first["direct"] + first["deferred"] + first["nested"]
            if case in browser_cases | computer_cases:
                assert first["client_ready"] and len(clients) == 1
                client = clients[0]
                assert isinstance(client, CuaReplMCPClient)
                actual = session.cua_repl_companions.instances[session.cua_repl_companions.active_key].config
                assert actual.source.startswith(SOURCE_PREFIX)
                if case in browser_cases - {"stock_union"}:
                    assert client.home is None
                    options = json.loads(actual.args[-1].split("await startNativeCua(", 1)[1].removesuffix(");"))
                    assert options["enabledSurfaces"] == ["browser"]
                    assert all(options[key] is None for key in ("python", "pythonModuleRoot", "approvalHome", "implementation", "nativeHelper"))
                    assert not psutil.Process(client.process_handle.process.pid).children(recursive=True)
                    await client.call_tool("js_reset", {}, request_owner={"conversation_id": "production-thread", "turn_id": "production-reset"})
                    assert not psutil.Process(client.process_handle.process.pid).children(recursive=True)
                if case in browser_cases:
                    results = [event.data for event in events if event.type == "tool_result"]
                    assert len(results) == 2, results
                    surface = json.loads(results[0]["summary"].splitlines()[-1])
                    assert surface["browser"] == "function"
                    assert surface["computer"] == ("function" if case == "stock_union" else "undefined")
                    if case != "stock_union":
                        assert surface["stateKeys"] == ["browser"]
                    screenshot = results[-1]
                    assert screenshot["mcp_source"]["result_meta"] == {"codex/toolSurface": {"kind": "browserUse", "backend": "iab"}}
                    assert [item for item in screenshot["mcp_result"]["content"] if item["type"] == "image"] == [{"type": "image", "data": _PNG, "mimeType": "image/png"}]
                    screenshot_calls = wire.sent_code("var tab=await cua.getTab('tab-one',{browser:'iab'});var image=await tab.screenshot();nodeRepl.write(JSON.stringify({id:image.target.id,width:image.width,height:image.height}))")
                    assert len(screenshot_calls) == 1
                    owner = screenshot_calls[0]["params"]["_meta"]["x-codex-turn-metadata"]
                    assert owner["session_id"] == "production-thread"
                    assert host_owners and all(item["turn_id"] == owner["turn_id"] for item in host_owners)
                    assert not client._session._request_owners
            health = [path for path, _body in desktop.requests if path == "/v1/health"]
            if case in {"manual_computer", "ordinary_canonical", "disabled_server", "strict_policy"}:
                assert not health
            evidence = {"case": case, "snapshots": snapshots, "host_owners": host_owners,
                "health_reads": len(health), "process_starts": process_starts,
                "desktop_requests": [path for path, _body in desktop.requests],
                "results": [event.data for event in events if event.type == "tool_result"]}
            await session.aclose()
            assert not backend.process.processes
            if case in browser_cases - {"stock_union"}:
                assert not any(Path(executable).name in {Path(sys.executable).name, "cua-macos"} for executable in process_starts)
                assert not (state / "data/agent-runtime/computer-use-native").exists()
            evidence["closed_processes"] = len(backend.process.processes)
            return evidence
    finally:
        desktop.release_all()
        await session.aclose()
        await source.stop_all()
        await environments.close()
        artifacts.shutdown()
        agent.close(release_lease=True)


if __name__ == "__main__" and sys.argv[1] == "--production-worker":
    sys.path.insert(0, str(ROOT))
    print(json.dumps(asyncio.run(_production_worker(sys.argv[2], Path(sys.argv[3]))), ensure_ascii=False))
