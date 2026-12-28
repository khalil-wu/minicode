"""macOS receiving ownership/approval through the real MCP and native wire.

Controlled-wire cases make no macOS execution claim. The production read case
uses the compiled independent helper and enumerates actual windows without
requesting Accessibility or Screen Recording permissions.
"""
import asyncio
from dataclasses import replace
import json
import os
from pathlib import Path
import shutil
import sys
from types import SimpleNamespace

import psutil
import pytest

from backend.mcp.cua_approval_store import NativeAppApprovalStore, native_approval_home
from backend.mcp.cua_repl import CuaTurn, is_configured_cua
from backend.mcp.manager import MCPServerConfig
from backend.mcp import native_cua_macos as macos
from backend.mcp.native_cua_runtime import (MACOS_PROVIDER, NATIVE_PROVIDER, PROVIDER,
    native_cua_config, receiving_implementation)
from backend.tests.browser.test_native_cua_runtime import native_companion, text, OWNER


REQUEST_OWNER = {"session_id": "receiving-session", "conversation_id": OWNER["session_id"], "turn_id": OWNER["turn_id"]}


def rows(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


@pytest.fixture
def mac_wire(tmp_path, monkeypatch):
    helper = tmp_path / "controlled-native-macos"
    fixture = Path(__file__).parents[1] / "fixtures/native_cua_macos_host.py"
    helper.write_text("#!" + sys.executable + "\n" + fixture.read_text(), encoding="utf-8")
    helper.chmod(0o755)
    monkeypatch.setattr(macos, "native_macos_helper_path", lambda: helper)
    monkeypatch.setattr(macos, "sys", SimpleNamespace(platform="darwin", stderr=sys.stderr))
    production = (Path(macos.__file__).with_name("native_cua_macos.py")).read_text()
    # Carry the production receiver/main/session through the actual execution
    # payload. Only the OS interpreter guard and native wire are controlled.
    source = ("import sys;sys.path.insert(0," + repr(str(Path(__file__).parents[3])) + ")\n"
        "import json,os\nfrom pathlib import Path\nfrom types import SimpleNamespace\n"
        "core={'__name__':'minicode_mac_wire_fixture'}\n"
        "exec(compile(" + repr(production) + ",'native_cua_macos.py','exec'),core)\n"
        "core['sys']=SimpleNamespace(platform='darwin',argv=sys.argv,stdin=sys.stdin,stderr=sys.stderr)\n"
        "log=Path(os.environ['MINICODE_CUA_FIXTURE_LOG'])\n"
        "class RecordedSession(core['NativeCuaSession']):\n"
        " def dispatch(self,method,args,owner):\n"
        "  result=super().dispatch(method,args,owner)\n"
        "  with log.open('a',encoding='utf-8') as stream: stream.write(json.dumps({'receiver_mac':True,'method':method,'args':args,'owner':owner})+'\\n')\n"
        "  return result\n"
        "core['NativeCuaSession']=RecordedSession\ncore['main']()\n")
    return SimpleNamespace(helper=helper, source=source)


def test_native_selection_remains_bound_to_the_captured_receiving_os():
    assert receiving_implementation(NATIVE_PROVIDER, "macos") == MACOS_PROVIDER
    assert receiving_implementation(NATIVE_PROVIDER, "windows") == PROVIDER
    with pytest.raises(ValueError, match="Windows receiving environment"):
        receiving_implementation(PROVIDER, "macos")
    with pytest.raises(ValueError, match="macOS receiving environment"):
        receiving_implementation(MACOS_PROVIDER, "windows")
    with pytest.raises(ValueError, match="no adapter"):
        receiving_implementation(NATIVE_PROVIDER, "linux")
    selected = MCPServerConfig("cua_repl", command="receiving-node", env={
        "MINICODE_CUA_PROVIDER": MACOS_PROVIDER, "CUA_REPL_ENABLED_SURFACES": "computer",
        "MINICODE_CUA_PYTHON": "/receiving/python", "MINICODE_CUA_NATIVE_HELPER": "/receiving/cua-macos"})
    assert is_configured_cua(selected)
    attachment = SimpleNamespace(is_remote=True, peer_info={"platformOs": "macos"})
    actual = native_cua_config(selected, attachment, {"macos": {"bundle_ids": {"fixture.mac.editor": "deny"}}})
    assert actual.command == "receiving-node" and actual.args[:3] == ["--expose-internals", "--input-type=module", "--eval"]
    assert "ELECTRON_RUN_AS_NODE" not in actual.env
    with pytest.raises(ValueError, match="absolute independent helper path"):
        native_cua_config(replace(selected, env={**selected.env, "MINICODE_CUA_NATIVE_HELPER": "cua-macos"}), attachment, {})


@pytest.mark.asyncio
async def test_mac_wire_preserves_real_app_approval_ax_state_original_turn_and_revocation(tmp_path, monkeypatch, mac_wire):
    async with native_companion(tmp_path, monkeypatch,
            choice={"action": "accept", "content": {"persist": "always"}}, provider=NATIVE_PROVIDER,
            receiving_os="macos", receiver_source=mac_wire.source) as case:
        first = await case.client.call_tool("js", {"code": "var app=await cua.getApp({window_id:'11'}); await app.getState(); await app.screenshot(); await app.type({text:'fixture input'});"},
            request_owner=REQUEST_OWNER, request_meta={"x-codex-turn-metadata": {"session_id": "foreign", "turn_id": "foreign"}})
        assert not first.is_error, text(first)
        assert "AXTextArea" in text(first) and "unsaved fixture draft" in text(first)
        assert "macOS" in text(first) and "META/CMD" in text(first)
        assert len([item for item in first.content if item["type"] == "image"]) == 1
        assert len(case.approvals) == 1
        assert case.approvals[0]["_meta"]["tool_params"]["app"] == "fixture.mac.editor"
        actual = [row for row in rows(case.log) if row.get("receiver_mac")]
        assert all(row["owner"] == {**OWNER, "thread_id": OWNER["session_id"]} for row in actual)
        store = NativeAppApprovalStore(native_approval_home())
        approved = store.get("fixture.mac.editor")
        assert approved["bundle_id"] == "fixture.mac.editor" and approved["display_name"] == "Fixture Mac Editor"
        foreign = await case.client.call_tool("js", {"code": "await app.getState();"},
            request_owner={**REQUEST_OWNER, "turn_id": "foreign-turn"})
        assert foreign.is_error and "another thread or turn" in text(foreign)
        store.remove("fixture.mac.editor")
        revoked = await case.client.call_tool("js", {"code": "await app.type({text:'must not run'});"}, request_owner=REQUEST_OWNER)
        assert revoked.is_error and "approval was revoked" in text(revoked)
        assert len([row for row in rows(case.log) if row.get("native_mac") and row.get("method") == "type_text"]) == 1
        companion = next(iter(case.owner.instances.values()))
        await CuaTurn(companion, OWNER["session_id"], OWNER["turn_id"]).finish_after(())
        retired = await case.client.call_tool("js", {"code": "await app.getState();"}, request_owner=REQUEST_OWNER)
        assert retired.is_error and "KeyError" in text(retired)
        native = next(row["ready"] for row in rows(case.log) if row.get("native_mac") and row.get("ready"))
    assert not psutil.pid_exists(native["pid"])
    assert any(row.get("closed", {}).get("remainingTargetCount") == 0 for row in rows(case.log))


@pytest.mark.asyncio
async def test_mac_bundle_deny_overrides_default_allow_before_elicitation_or_native_authorization(tmp_path, monkeypatch, mac_wire):
    async with native_companion(tmp_path, monkeypatch,
            choice={"action": "accept", "content": {"persist": "session"}}, provider=MACOS_PROVIDER,
            receiving_os="macos", receiver_source=mac_wire.source,
            app_access={"default_app_access": "allow", "macos": {"bundle_ids": {"fixture.mac.editor": "deny"}}}) as case:
        result = await case.client.call_tool("js", {"code": "await cua.getApp({window_id:'11'});"}, request_owner=REQUEST_OWNER)
        assert result.is_error and "denied by the captured configuration" in text(result)
        assert not case.approvals
        assert not {"authorize", "get_state", "screenshot", "type_text"} & {
            row.get("method") for row in rows(case.log) if row.get("native_mac")}


@pytest.mark.asyncio
@pytest.mark.parametrize("ending", ["owner_cancel", "reset", "turn_close"])
async def test_mac_pending_image_closes_the_original_native_process_and_drains_large_output(tmp_path, monkeypatch, mac_wire, caplog, ending):
    caplog.set_level("INFO", logger="backend.mcp.client")
    async with native_companion(tmp_path, monkeypatch,
            choice={"action": "accept", "content": {"persist": "session"}}, provider=MACOS_PROVIDER,
            receiving_os="macos", receiver_source=mac_wire.source, blocked=True) as case:
        cancel = asyncio.Event()
        active = asyncio.create_task(case.client.call_tool("js", {"code": "var app=await cua.getApp({window_id:'11'}); await app.screenshot();", "timeout_ms": 30000},
            request_owner={**REQUEST_OWNER, "cancel_event": cancel}))
        async with asyncio.timeout(10):
            while True:
                blocked = next((row for row in rows(case.log) if row.get("native_mac") and row.get("blocked")), None)
                if blocked:
                    break
                if active.done():
                    pytest.fail(text(await active))
                await asyncio.sleep(0.01)
        original = psutil.Process(blocked["pid"])
        created = original.create_time()
        if ending == "owner_cancel":
            cancel.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(active, 10)
        elif ending == "reset":
            result = await asyncio.wait_for(case.client.call_tool("js_reset"), 10)
            assert not result.is_error, text(result)
        else:
            assert await asyncio.wait_for(case.client.host.request("closeActiveTurn",
                {"sessionId": OWNER["session_id"], "turnId": OWNER["turn_id"]}), 10)
        if ending != "owner_cancel":
            assert (await asyncio.wait_for(active, 10)).is_error
        # Caller cancellation sends an asynchronous MCP notification. Observe
        # the original receiver's close before inspecting its native child.
        async with asyncio.timeout(10):
            while not (receiving_receipts := [record.args[2] for record in caplog.records
                    if record.name == "backend.mcp.client" and isinstance(record.args, tuple)
                    and len(record.args) == 3 and isinstance(record.args[2], dict)
                    and record.args[2].get("pid") == blocked["originalParentPid"]]):
                await asyncio.sleep(0.01)
        assert receiving_receipts[0]["code"] == 0
        assert receiving_receipts[0]["reason"] == (
            "original turn cancelled" if ending == "turn_close" else "original kernel cancelled")
        assert not original.is_running() or original.create_time() != created
        assert not psutil.pid_exists(blocked["originalParentPid"])
        receipts = [row for row in rows(case.log) if row.get("native_mac") and row.get("closed")]
        assert len(receipts) == 1 and receipts[0]["closed"]["remainingTargetCount"] == 0
        # Process-owned AX nonces disappear with the original helper; no new
        # process is launched just to impersonate another process's cleanup.
        assert len([row for row in rows(case.log) if row.get("native_mac") and row.get("ready")]) == 1


def test_mac_settings_requires_the_actual_independent_executable_probe_before_ready(tmp_path, monkeypatch, mac_wire):
    from backend.services import computer_use_settings as service

    monkeypatch.setattr(service, "os", SimpleNamespace(name="posix"))
    monkeypatch.setattr(service, "sys", SimpleNamespace(platform="darwin"))
    selected = MCPServerConfig("cua_repl", command=shutil.which("node"), env={
        "MINICODE_CUA_PROVIDER": NATIVE_PROVIDER, "CUA_REPL_ENABLED_SURFACES": "computer"})
    owner = {"session_id": "original", "conversation_id": "thread", "workspace_root": str(tmp_path)}
    ready = service._payload(owner, selected, "selection", ("local",), True)
    assert ready["available"] and ready["capabilities"]["persist_modes"] == ["session", "always"]
    monkeypatch.setenv("MINICODE_CUA_FIXTURE_IMPLEMENTATION", "minicode-win32")
    rejected = service._payload(owner, selected, "selection", ("local",), True)
    assert not rejected["available"] and rejected["status"] == "unavailable"
    assert "did not confirm" in rejected["reason"]


@pytest.mark.skipif(sys.platform != "darwin", reason="Actual independent macOS receiver read")
@pytest.mark.asyncio
async def test_production_macos_companion_reads_actual_windows_and_closes_its_native_process(tmp_path, monkeypatch, caplog):
    if not macos.native_macos_helper_path().is_file():
        pytest.skip("Independent macOS helper must be built before the actual receiving read")
    caplog.set_level("INFO", logger="backend.mcp.client")
    async with native_companion(tmp_path, monkeypatch, choice={"action": "decline"},
            provider=MACOS_PROVIDER, receiving_os="macos", production=True) as case:
        result = await case.client.call_tool("js", {"code": "var actualWindows=await cua.getState(); nodeRepl.write({actualWindowCount:actualWindows.length});"}, request_owner=REQUEST_OWNER)
        assert not result.is_error, text(result)
        assert "native macOS computer API" in text(result) and "actualWindowCount" in text(result)
        assert not case.approvals
        native_processes = [process for process in psutil.Process().children(recursive=True)
            if process.cmdline() == [str(macos.native_macos_helper_path())]]
        assert len(native_processes) == 1
        native = native_processes[0]
        created, parent = native.create_time(), native.ppid()
    assert not native.is_running() or native.create_time() != created
    receipts = [record.args[2] for record in caplog.records
        if record.name == "backend.mcp.client" and isinstance(record.args, tuple)
        and len(record.args) == 3 and isinstance(record.args[2], dict)
        and record.args[2].get("pid") == parent]
    assert len(receipts) == 1 and receipts[0]["code"] == 0
    assert receipts[0]["reason"] == "natural exit"


@pytest.mark.asyncio
async def test_mac_codex_list_apps_and_get_app_selectors_and_initial_ax_emission(tmp_path, monkeypatch, mac_wire):
    async with native_companion(tmp_path, monkeypatch,
            choice={"action": "accept", "content": {"persist": "session"}}, provider=MACOS_PROVIDER,
            receiving_os="macos", receiver_source=mac_wire.source) as case:
        listed = await case.client.call_tool("js", {"code": """
            const apps = await cua.listApps({ emit: false });
            nodeRepl.write(JSON.stringify({ count: apps.length, first: apps[0] }));
        """}, request_owner=REQUEST_OWNER)
        assert not listed.is_error, text(listed)
        parsed = json.loads(text(listed))
        assert parsed["count"] == 1
        assert parsed["first"]["id"] == "fixture.mac.editor"
        assert parsed["first"]["isRunning"] is True
        assert parsed["first"]["windows"][0]["id"] == 11

        # Select by app display name: triggers approval and emits initial AX tree text automatically.
        by_name = await case.client.call_tool("js", {"code": """
            const app = await cua.getApp("Fixture Mac Editor");
            nodeRepl.write(JSON.stringify({ window_id: app.window_id, app_id: app.app_id, name: app.name }));
        """}, request_owner=REQUEST_OWNER)
        assert not by_name.is_error, text(by_name)
        assert len(case.approvals) == 1
        assert case.approvals[0]["_meta"]["tool_params"]["app"] == "fixture.mac.editor"
        assert "[0] AXWindow" in text(by_name)
        assert "[1] AXTextArea" in text(by_name) and "unsaved fixture draft" in text(by_name)

        # Select by bundle ID, .app path, { windowId }, and { window_id } (session already approved).
        selectors = await case.client.call_tool("js", {"code": """
            const a1 = await cua.getApp("fixture.mac.editor");
            const a2 = await cua.getApp("/fixture/Mac Editor.app");
            const a3 = await cua.getApp({ windowId: 11 });
            const a4 = await cua.getApp({ window_id: "11" });
            let missingErr = "";
            try { await cua.getApp("Nonexistent App"); } catch (e) { missingErr = e.message; }
            nodeRepl.write(JSON.stringify({
                ids: [a1.window_id, a2.window_id, a3.window_id, a4.window_id],
                missingErr,
            }));
        """}, request_owner=REQUEST_OWNER)
        assert not selectors.is_error, text(selectors)
        assert len(case.approvals) == 1
        assert '"ids":["11","11","11","11"]' in text(selectors)
        assert "No running window found for app" in text(selectors)


@pytest.mark.asyncio
async def test_mac_codex_app_methods_and_validation_parity(tmp_path, monkeypatch, mac_wire):
    async with native_companion(tmp_path, monkeypatch,
            choice={"action": "accept", "content": {"persist": "session"}}, provider=MACOS_PROVIDER,
            receiving_os="macos", receiver_source=mac_wire.source) as case:
        result = await case.client.call_tool("js", {"code": """
            const app = await cua.getApp("Fixture Mac Editor");
            const diffState = await app.getAXState({ emit: false });
            const fullState = await app.getAXState({ disableDiffing: true, emit: false });
            const silentShot = await app.getScreenshot({ emit: false });
            const both = await app.getAXStateAndScreenshot({ disableDiffing: true });

            await app.click(5);
            await app.click([10, 20], { mouseButton: "r", clickCount: 2, key: "Shift", durationMs: 500 });
            await app.drag([1, 2], [3, 4]);
            await app.scroll(5, "down", 2);
            await app.scroll([10, 20], "up", 1);
            await app.selectText(5, "draft", { prefix: "fixture ", suffix: "", selectionType: "extend" });
            await app.setValue(5, "hello");
            await app.performSecondaryAction(5, "AXShowMenu");
            await app.paste("copied", { format: "md" });
            await app.typeText("typed");
            await app.pressKey("CMD+A", { durationMs: 500 });

            const errors = {};
            try { await app.scroll(5, "down", { pixels: 100 }); } catch (e) { errors.scrollPixels = e.message; }
            try { await app.typeText("nope", 5); } catch (e) { errors.typeElement = e.message; }
            try { await app.pressKey("A", { durationMs: 30001 }); } catch (e) { errors.badDuration = e.message; }

            nodeRepl.write(JSON.stringify({
                diffState,
                hasAxWindow: fullState.includes("[0] AXWindow"),
                isUint8: ArrayBuffer.isView(silentShot) && Object.prototype.toString.call(silentShot) === "[object Uint8Array]",
                pngMagic: Array.from(silentShot.slice(0, 4)),
                bothHasState: both.state.includes("[1] AXTextArea"),
                bothIsUint8: ArrayBuffer.isView(both.screenshot) && Object.prototype.toString.call(both.screenshot) === "[object Uint8Array]",
                errors,
            }));
        """}, request_owner=REQUEST_OWNER)
        assert not result.is_error, text(result)
        # Only getAXStateAndScreenshot emitted an image (silentShot had emit: false).
        assert len([item for item in result.content if item["type"] == "image"]) == 1
        summary = json.loads(result.content[-1]["text"])
        assert summary["diffState"] == "(no accessibility changes)"
        assert summary["hasAxWindow"] is True
        assert summary["isUint8"] is True
        assert summary["pngMagic"] == [0x89, 0x50, 0x4E, 0x47]
        assert summary["bothHasState"] is True
        assert summary["bothIsUint8"] is True
        assert "pages, not pixels" in summary["errors"]["scrollPixels"]
        assert "only supported on Linux" in summary["errors"]["typeElement"]
        assert "0 to 30000" in summary["errors"]["badDuration"]

        native_calls = [row for row in rows(case.log) if row.get("native_mac") and row.get("method")]
        by_method = {}
        for call in native_calls:
            by_method.setdefault(call["method"], []).append(call["args"])

        assert by_method["click"][0]["element_index"] == 5
        assert by_method["click"][1]["x"] == 10 and by_method["click"][1]["y"] == 20
        assert by_method["click"][1]["mouse_button"] == "right"
        assert by_method["click"][1]["click_count"] == 2
        assert by_method["click"][1]["key"] == "Shift"
        assert by_method["click"][1]["duration"] == 0.5
        assert by_method["drag"][0]["from_x"] == 1 and by_method["drag"][0]["to_y"] == 4
        assert by_method["scroll"][0]["element_index"] == 5 and by_method["scroll"][0]["direction"] == "down" and by_method["scroll"][0]["pages"] == 2
        assert by_method["scroll"][1]["x"] == 10 and by_method["scroll"][1]["direction"] == "up" and by_method["scroll"][1]["pages"] == 1
        assert by_method["select_text"][0]["element_index"] == 5 and by_method["select_text"][0]["text"] == "draft"
        assert by_method["select_text"][0]["prefix"] == "fixture " and by_method["select_text"][0]["selection_type"] == "extend"
        assert by_method["set_value"][0]["element_index"] == 5 and by_method["set_value"][0]["value"] == "hello"
        assert by_method["perform_secondary_action"][0]["element_index"] == 5 and by_method["perform_secondary_action"][0]["action"] == "AXShowMenu"
        assert by_method["paste"][0]["text"] == "copied" and by_method["paste"][0]["format"] == "md"
        assert by_method["type_text"][0]["text"] == "typed"
        assert by_method["press_key"][0]["key"] == "CMD+A" and by_method["press_key"][0]["duration"] == 0.5

