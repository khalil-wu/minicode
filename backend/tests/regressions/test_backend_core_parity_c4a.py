"""Targeted regression tests for Wave C4a backend core parity fixes.

Covers all 7 items:
1. AUDIT261205-CORE-006: incremental write_stdin consumption cursor & full transcript preservation
2. AUDIT261204-TOOLS-10: shell-wrapped apply_patch interception with real FrozenExecCommand
3. AUDIT261205-CORE-015: Codex short_display_path skipping src/build/dist/node_modules
4. AUDIT261204-W4LM-07: per-URL PAC FindProxyForURL evaluation, multi-branch & DIRECT routing
5. AUDIT261204-W8RS1-03: GCP credential_file propagated as GOOGLE_APPLICATION_CREDENTIALS
6. AUDIT261204-W11RPC-11: model_catalog_json scoped per config/runtime without global bleed
7. AUDIT261205-CORE-017: gpt-6.1-terra request capabilities (verbosity + priority service_tier)
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import shlex
import sys
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from backend.agent.command_actions import parse_command_actions
from backend.agent.final_tool_request import FinalExecutableToolRequest
from backend.agent.tool_events import tool_call_start_event
from backend.application_network import (
    ApplicationNetworkController,
    ApplicationNetworkDenied,
    ApplicationNetworkPolicy,
    DestinationPolicy,
    application_http_client,
)
from backend.artifact.store import ArtifactStore
from backend.config import load_config, load_llm_settings
from backend.llm import proxy_policy
from backend.llm.base import LLMMessage, StreamEventType, ToolCallEvent
from backend.llm.gcp import gcp_command_config, setup_gcp_provider
from backend.llm.model_catalog import (
    clear_custom_model_catalog,
    custom_model_catalog_snapshot,
    responses_model_catalog_entry,
)
from backend.llm.model_request_policy import source_model_request_capabilities
from backend.llm.model_runtime import ModelRuntime
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.permissions.environment_command import EnvironmentCommandPolicy
from backend.permissions.environment_scope import EnvironmentPermissionScope
from backend.permissions.exec_policy import ExecPolicyDecision, FrozenExecCommand
from backend.runtime_env import ShellEnvironmentPolicy
from backend.sandbox.policy import (
    FileSystemSandboxPolicy,
    PermissionProfile,
    SandboxPolicy,
)
from backend.services.draft_model_selection_service import draft_model_selection
from backend.services.llm_adapter_factory import build_provider_adapter, create_session_llm
from backend.terminal.manager import BackgroundCommand, BackgroundCommandManager
from backend.tests.support.native_command_harness import configure_command_context, execute_command
from backend.tests.providers.test_bedrock_provider_chain import endpoint
from backend.tools.apply_patch_parser import extract_intercepted_apply_patch
from backend.tools.command_tool import ExecCommandTool, RunCommandTool
from backend.tools.monitor_tool import MonitorTool, WriteStdinTool


def _py_cmd(code: str) -> str:
    if sys.platform == "win32":
        return "& '" + sys.executable.replace("'", "''") + "' -u -c '" + code.replace("'", "''") + "'"
    return shlex.quote(sys.executable) + " -u -c " + shlex.quote(code)


# ---------------------------------------------------------------------------
# 1. AUDIT261205-CORE-006: write_stdin incremental output consumption cursor
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_core_006_write_stdin_in_memory_consumes_incrementally_and_keeps_transcript():
    manager = BackgroundCommandManager(session_id="core006-memory")
    command = BackgroundCommand(
        command_id="cmd-mem",
        command="synthetic",
        cwd="/workspace",
        conversation_id="owner",
        output="phase A\n",
        output_bytes=8,
        output_chars=8,
        unified_session_id=1001,
    )
    manager._commands[command.command_id] = command
    manager._session_id_to_command_id[1001] = command.command_id
    context = SimpleNamespace(cancel_event=None, run_context=None)

    outputs: list[str] = []
    for addition in ("", "", "phase B\n"):
        if addition:
            command.append_live_output(addition)
            command.output_bytes += len(addition.encode("utf-8"))
            command.output_chars += len(addition)
        res = await WriteStdinTool()._write_stdin(
            manager,
            command.command_id,
            "",
            conversation_id="owner",
            close_stdin=False,
            context=context,
            approval_args={"session_id": 1001, "chars": "", "max_output_tokens": 10000},
            wait_ms=0,
            cursor=None,
        )
        outputs.append(res.runtime_metadata["unified_exec_output"]["output"])

    assert outputs == ["phase A\n", "", "phase B\n"]
    # Full transcript remains intact for UI/diagnostics.
    full_snapshot = manager.get_output_snapshot(command.command_id, conversation_id="owner", max_chars=1000)
    assert full_snapshot is not None
    assert full_snapshot[0] == "phase A\nphase B\n"


@pytest.mark.asyncio
async def test_core_006_real_process_exec_and_write_stdin_consume_once_and_preserve_utf8(tmp_path):
    manager = BackgroundCommandManager(session_id="core006-real")
    context = ToolExecutionContext(
        permission=PermissionContext(mode="bypass"),
        workspace_root=tmp_path,
        conversation_id="conv-core006",
        session_id="core006-real",
        background_manager=manager,
    )
    exec_tool = ExecCommandTool(ArtifactStore(storage_dir=str(tmp_path / "artifacts")), manager)
    configure_command_context(exec_tool, context, sandbox_policy=SandboxPolicy.bypass())
    write_tool = WriteStdinTool()
    try:
        code = (
            "import sys, time\n"
            "print('PHASE_A_中文', flush=True)\n"
            "line = sys.stdin.readline()\n"
            "print('PHASE_B_🌍:' + line.strip(), flush=True)\n"
            "print('EXIT_TAIL', flush=True)\n"
        )
        first = await execute_command(exec_tool, {"cmd": _py_cmd(code), "tty": True, "yield_time_ms": 600}, context)
        assert not first.is_error
        command_id = first.runtime_metadata["command_id"]
        session_id = first.runtime_metadata["session_id"]
        assert session_id is not None
        assert "PHASE_A_中文" in first.runtime_metadata["unified_exec_output"]["output"]

        # Immediate empty poll with no new output must return empty output (not repeat PHASE_A).
        empty_poll = await write_tool._write_stdin(
            manager,
            command_id,
            "",
            conversation_id=context.conversation_id,
            close_stdin=False,
            context=context,
            approval_args={"session_id": session_id, "chars": "", "max_output_tokens": 10000},
            wait_ms=0,
            cursor=None,
        )
        assert empty_poll.runtime_metadata["unified_exec_output"]["output"] == ""

        # Write stdin to trigger PHASE_B + exit tail.
        second = await write_tool._write_stdin(
            manager,
            command_id,
            "ping\n",
            conversation_id=context.conversation_id,
            close_stdin=False,
            context=context,
            approval_args={"session_id": session_id, "chars": "ping\n", "max_output_tokens": 10000},
            wait_ms=3000,
            cursor=None,
        )
        second_out = second.runtime_metadata["unified_exec_output"]["output"]
        assert "PHASE_A_中文" not in second_out
        assert "PHASE_B_🌍:ping" in second_out
        assert "EXIT_TAIL" in second_out

        # The native terminal receipt reclaims its public process id on exit.
        after_exit = await write_tool._write_stdin(
            manager,
            command_id,
            "",
            conversation_id=context.conversation_id,
            close_stdin=False,
            context=context,
            approval_args={"session_id": session_id, "chars": "", "max_output_tokens": 10000},
            wait_ms=0,
            cursor=None,
        )
        assert after_exit.is_error
        assert after_exit.native_tool_output == f"write_stdin failed: Unknown process id {session_id}"

        # Independent full transcript via monitor(cursor=0) still has everything.
        transcript = await MonitorTool().execute({"command_id": command_id, "cursor": 0, "max_chars": 10000}, context)
        assert "PHASE_A_中文" in transcript.content
        assert "PHASE_B_🌍:ping" in transcript.content
        assert "EXIT_TAIL" in transcript.content
    finally:
        await manager.shutdown()


@pytest.mark.asyncio
async def test_core_006_concurrent_polls_and_split_utf8_bytes_consume_each_byte_once(tmp_path):
    manager = BackgroundCommandManager(session_id="core006-utf8")
    out_file = tmp_path / "stream.output"
    # Write complete ASCII + first 2 bytes of 3-byte UTF-8 '中' (0xE4 0xB8 0xAD) while running.
    out_file.write_bytes(b"hello-" + b"\xe4\xb8")
    command = BackgroundCommand(
        command_id="cmd-utf8",
        command="synthetic",
        cwd=str(tmp_path),
        conversation_id="owner",
        status="running",
        output_path=str(out_file),
        output_bytes=8,
        output_chars=7,
        unified_session_id=1002,
    )
    manager._commands[command.command_id] = command
    manager._session_id_to_command_id[1002] = command.command_id
    context = SimpleNamespace(cancel_event=None, run_context=None)
    tool = WriteStdinTool()

    # Concurrent polls on the same terminal: only ONE gets "hello-", the other gets "".
    r1, r2 = await asyncio.gather(
        tool._write_stdin(
            manager, command.command_id, "", conversation_id="owner", close_stdin=False,
            context=context, approval_args={"session_id": 1002, "chars": ""}, wait_ms=0, cursor=None,
        ),
        tool._write_stdin(
            manager, command.command_id, "", conversation_id="owner", close_stdin=False,
            context=context, approval_args={"session_id": 1002, "chars": ""}, wait_ms=0, cursor=None,
        ),
    )
    got = sorted([r1.runtime_metadata["unified_exec_output"]["output"], r2.runtime_metadata["unified_exec_output"]["output"]])
    assert got == ["", "hello-"]

    # Completing the final UTF-8 byte produces clean '中' without replacement characters.
    with out_file.open("ab") as fh:
        fh.write(b"\xad\n")
    command.output_bytes = out_file.stat().st_size
    r3 = await tool._write_stdin(
        manager, command.command_id, "", conversation_id="owner", close_stdin=False,
        context=context, approval_args={"session_id": 1002, "chars": ""}, wait_ms=0, cursor=None,
    )
    assert r3.runtime_metadata["unified_exec_output"]["output"] == "中\n"

    # This collector retains the delta and records its later projection budget.
    big_delta = "X" * 1000
    with out_file.open("ab") as fh:
        fh.write(big_delta.encode("utf-8"))
    command.output_bytes = out_file.stat().st_size
    r4 = await tool._write_stdin(
        manager, command.command_id, "", conversation_id="owner", close_stdin=False,
        context=context, approval_args={"session_id": 1002, "chars": "", "max_output_tokens": 10}, wait_ms=0, cursor=None,
    )
    u4 = r4.runtime_metadata["unified_exec_output"]
    assert u4["output"] == big_delta
    assert u4["original_token_count"] == 250
    assert r4.runtime_metadata["unified_exec_max_output_tokens"] == 10


# ---------------------------------------------------------------------------
# 2. AUDIT261204-TOOLS-10: shell apply_patch interception with FrozenExecCommand
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("tool_cls,arg_name", [(ExecCommandTool, "cmd"), (RunCommandTool, "command")])
async def test_tools_10_shell_apply_patch_reaches_patch_execution_without_shell(tmp_path, tool_cls, arg_name):
    patch_cmd = (
        "apply_patch <<'PATCH'\n"
        "*** Begin Patch\n"
        "*** Add File: created.txt\n"
        "+hello from intercepted patch\n"
        "*** End Patch\n"
        "PATCH"
    )
    assert extract_intercepted_apply_patch(patch_cmd) is not None

    class NoShellTool(tool_cls):
        async def _execute_foreground(self, *args, **kwargs):
            raise AssertionError("shell foreground must never run for intercepted apply_patch")

        async def _execute_background(self, *args, **kwargs):
            raise AssertionError("shell background must never run for intercepted apply_patch")

    tool = NoShellTool(ArtifactStore(storage_dir=str(tmp_path / "artifacts")))
    args = {arg_name: patch_cmd}
    request = FinalExecutableToolRequest.freeze(ToolCallEvent(id="call-patch", name=tool.name, arguments=args))
    permission = PermissionContext(mode="auto", workspace_root=tmp_path)
    policy = SandboxPolicy.workspace_default(tmp_path)
    frozen = FrozenExecCommand.capture(
        request,
        argv=("/bin/sh", "-c", patch_cmd),
        policy_argv=("/bin/sh", "-c", patch_cmd),
        cwd=tmp_path,
        configured_shell=Path("/bin/sh"),
        permission=permission,
        profile=policy.permission_profile,
        resolved_profile=policy.resolve(cwd=tmp_path),
        windows_sandbox_level="disabled",
        sandbox_permissions="use_default",
        prefix_rule=None,
        environment_id="local",
        policy=policy,
        additional_permissions_present=False,
    )
    assert not hasattr(frozen, "resolved_profile")
    decision = ExecPolicyDecision(
        command=frozen,
        kind="skip",
        reason=None,
        bypass_sandbox=False,
        proposed_amendment=None,
        parsed_commands=(),
        evidence_json="{}",
    )
    context = ToolExecutionContext(
        permission=permission,
        workspace_root=tmp_path,
        exec_policy_decision=decision,
        authorization_digest=frozen.execution_digest,
    )

    result = await tool.execute(args, context)
    assert not result.is_error, result.content
    assert (tmp_path / "created.txt").read_text(encoding="utf-8") == "hello from intercepted patch\n"
    if tool_cls is ExecCommandTool:
        assert "unified_exec_output" in result.runtime_metadata
        assert "created.txt" in result.runtime_metadata["unified_exec_output"]["output"]


@pytest.mark.asyncio
async def test_tools_10_shell_apply_patch_enforces_sandbox_and_cancel(tmp_path):
    outside = tmp_path.parent / f"outside-{tmp_path.name}.txt"
    patch_cmd = (
        "apply_patch <<'PATCH'\n"
        "*** Begin Patch\n"
        f"*** Add File: {outside}\n"
        "+should be blocked\n"
        "*** End Patch\n"
        "PATCH"
    )
    tool = ExecCommandTool(ArtifactStore(storage_dir=str(tmp_path / "artifacts")))
    args = {"cmd": patch_cmd}
    request = FinalExecutableToolRequest.freeze(ToolCallEvent(id="call-blocked", name="exec_command", arguments=args))
    permission = PermissionContext(mode="auto", workspace_root=tmp_path)
    policy = SandboxPolicy.workspace_default(tmp_path)
    frozen = FrozenExecCommand.capture(
        request,
        argv=("/bin/sh", "-c", patch_cmd),
        policy_argv=("/bin/sh", "-c", patch_cmd),
        cwd=tmp_path,
        configured_shell=Path("/bin/sh"),
        permission=permission,
        profile=policy.permission_profile,
        resolved_profile=policy.resolve(cwd=tmp_path),
        windows_sandbox_level="disabled",
        sandbox_permissions="use_default",
        prefix_rule=None,
        environment_id="local",
        policy=policy,
        additional_permissions_present=False,
    )
    decision = ExecPolicyDecision(frozen, "skip", None, False, None, (), "{}")

    # 1. Blocked by managed sandbox writability (outside workspace_root).
    context = ToolExecutionContext(
        permission=permission,
        workspace_root=tmp_path,
        exec_policy_decision=decision,
        authorization_digest=frozen.execution_digest,
    )
    blocked = await tool.execute(args, context)
    assert blocked.is_error
    assert "not writable" in blocked.content or "outside" in blocked.content.lower()
    assert not outside.exists()

    # 2. Cancelled before execution raises CancelledError without writing.
    cancel_event = asyncio.Event()
    cancel_event.set()
    cancel_ctx = ToolExecutionContext(
        permission=permission,
        workspace_root=tmp_path,
        exec_policy_decision=decision,
        authorization_digest=frozen.execution_digest,
        cancel_event=cancel_event,
    )
    with pytest.raises(asyncio.CancelledError):
        await tool.execute(args, cancel_ctx)
    assert not outside.exists()


@pytest.mark.asyncio
async def test_tools_10_shell_apply_patch_remote_environment_scope_enforced(tmp_path):
    patch_cmd = (
        "apply_patch <<'PATCH'\n"
        "*** Begin Patch\n"
        "*** Add File: /etc/denied.txt\n"
        "+denied\n"
        "*** End Patch\n"
        "PATCH"
    )
    ro_profile = PermissionProfile.managed(FileSystemSandboxPolicy.restricted(()))
    scope = EnvironmentPermissionScope(
        environment_id="remote-1",
        permission_profile=ro_profile,
        cwd_uri="file:///repo",
        workspace_root_uris=("file:///repo",),
        platform_os="linux",
    )
    env_policy = EnvironmentCommandPolicy(
        scope=scope,
        attachment=SimpleNamespace(is_remote=True),
        shell_environment_policy=ShellEnvironmentPolicy(),
        env_overrides={},
        timeout=None,
        allow_unsandboxed_commands=False,
    )
    tool = ExecCommandTool(ArtifactStore(storage_dir=str(tmp_path / "artifacts")))
    args = {"cmd": patch_cmd}
    request = FinalExecutableToolRequest.freeze(ToolCallEvent(id="call-rem", name="exec_command", arguments=args))
    permission = PermissionContext(mode="auto", workspace_root=tmp_path, environment_scope=scope)
    frozen = FrozenExecCommand.capture(
        request,
        argv=("/bin/sh", "-c", patch_cmd),
        policy_argv=("/bin/sh", "-c", patch_cmd),
        cwd=scope.resolve_path("file:///repo"),
        configured_shell="/bin/sh",
        permission=permission,
        profile=ro_profile,
        resolved_profile=None,
        environment_scope=scope,
        windows_sandbox_level="disabled",
        sandbox_permissions="use_default",
        prefix_rule=None,
        environment_id="remote-1",
        policy=env_policy,
        additional_permissions_present=False,
    )
    decision = ExecPolicyDecision(frozen, "skip", None, False, None, (), "{}")
    context = ToolExecutionContext(
        permission=permission,
        workspace_root=tmp_path,
        exec_policy_decision=decision,
        authorization_digest=frozen.execution_digest,
    )
    res = await tool.execute(args, context)
    assert res.is_error
    assert "not writable" in res.content


# ---------------------------------------------------------------------------
# 3. AUDIT261205-CORE-015: short_display_path skipping generic directories
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "command,expected_type,expected_path,expected_query,expected_name",
    [
        ("rg --files webview/src", "listFiles", "webview", None, None),
        ("ls ./dist", "listFiles", ".", None, None),
        ("rg TODO packages/app/node_modules/", "search", "app", "TODO", None),
        ("find app/build -type f", "listFiles", "app", None, None),
        ("ls packages/app", "listFiles", "app", None, None),
        ("rg --files src/", "listFiles", "src", None, None),
        ("ls build/src/", "listFiles", "build/src", None, None),
        ("rg --files foo/build/dist/src/", "listFiles", "foo", None, None),
        ("rg foo/bar webview/src", "search", "webview", "foo/bar", None),
        ("cat webview/src/main.ts", "read", "/audit/project/webview/src/main.ts", None, "main.ts"),
    ],
)
def test_core_015_short_display_path_parity(command, expected_type, expected_path, expected_query, expected_name):
    call = ToolCallEvent(id="path-test", name="exec_command", arguments={"cmd": command, "shell": "/bin/zsh", "login": False})
    event = tool_call_start_event(call, started_epoch=1, iteration_id="iter-1", workspace_root="/audit/project")
    actions = event.data["command_actions"]
    assert len(actions) == 1
    action = actions[0]
    assert action["type"] == expected_type
    assert action["path"] == expected_path
    if expected_query is not None:
        assert action["query"] == expected_query
    if expected_name is not None:
        assert action["name"] == expected_name


def test_core_015_windows_separator_short_display_path():
    from backend.agent.command_actions import _short_path

    assert _short_path(r"packages\app\src\\") == "app"
    assert _short_path(r"packages\app\node_modules\\") == "app"
    assert _short_path(r".\dist") == "."
    assert _short_path(r"src\\") == "src"
    assert parse_command_actions("ls packages/app/src/", "/workspace", powershell=False)[0]["path"] == "app"


# ---------------------------------------------------------------------------
# 4. AUDIT261204-W4LM-07: PAC per-URL evaluation & multi-branch routing
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_w4lm_07_pac_executes_per_url_branches_and_direct(tmp_path):
    records: list[dict[str, str]] = []
    servers = []

    async def start_server(label: str) -> int:
        async def handler(reader, writer):
            try:
                head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
                line = head.split(b"\r\n", 1)[0].decode("ascii")
                records.append({"server": label, "request_line": line})
                body = label.encode("ascii")
                writer.write(
                    b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: "
                    + str(len(body)).encode("ascii")
                    + b"\r\n\r\n"
                    + body
                )
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        server = await asyncio.start_server(handler, "127.0.0.1", 0)
        servers.append(server)
        return server.sockets[0].getsockname()[1]

    origin_port = await start_server("DIRECT")
    a_port = await start_server("PROXY_A")
    b_port = await start_server("PROXY_B")
    origin = f"http://127.0.0.1:{origin_port}"

    static_pac = tmp_path / "static.pac"
    static_pac.write_text(f'function FindProxyForURL(url, host) {{ return "PROXY 127.0.0.1:{a_port}"; }}')
    conditional_pac = tmp_path / "conditional.pac"
    conditional_pac.write_text(
        "function FindProxyForURL(url, host) {\n"
        f'  if (shExpMatch(url, "*/via-a*")) return "PROXY 127.0.0.1:{a_port}";\n'
        f'  if (url.indexOf("/via-b") >= 0) return "PROXY 127.0.0.1:{b_port}";\n'
        '  return "DIRECT";\n'
        "}\n"
    )

    clean_env = {
        k: v
        for k, v in os.environ.items()
        if k.lower()
        not in {
            "http_proxy", "https_proxy", "all_proxy", "no_proxy",
            "llm_proxy_url", "minicode_llm_proxy_url", "minicode_disable_system_proxy",
        }
    }

    try:
        with patch.dict(os.environ, clean_env, clear=True):
            proxy_policy.clear_system_proxy_cache()
            # Per-client routing across static + all 3 conditional branches.
            cases = [
                (static_pac, "/static", "PROXY_A"),
                (conditional_pac, "/via-a", "PROXY_A"),
                (conditional_pac, "/via-b", "PROXY_B"),
                (conditional_pac, "/direct", "DIRECT"),
            ]
            for pac_file, route, expected in cases:
                url = origin + route
                snapshot = {"proxies": {}, "exceptions": "", "pac_url": pac_file.as_uri()}
                with patch.object(proxy_policy, "_read_os_system_proxy_snapshot", return_value=snapshot):
                    async with application_http_client(url, policy=ApplicationNetworkPolicy(), timeout=5) as client:
                        resp = await client.get(url)
                        resp.raise_for_status()
                        assert resp.text == expected

            # Single reused client initialized with base origin routes each path to its own PAC branch.
            snapshot = {"proxies": {}, "exceptions": "", "pac_url": conditional_pac.as_uri()}
            with patch.object(proxy_policy, "_read_os_system_proxy_snapshot", return_value=snapshot):
                async with application_http_client(origin, policy=ApplicationNetworkPolicy(), timeout=5) as shared:
                    assert (await shared.get(origin + "/via-a")).text == "PROXY_A"
                    assert (await shared.get(origin + "/via-b")).text == "PROXY_B"
                    assert (await shared.get(origin + "/direct")).text == "DIRECT"

            # Managed policy denies disallowed host BEFORE PAC evaluation.
            controller = ApplicationNetworkController()
            controller.publish(0, DestinationPolicy(frozenset({"allowed.test"})))
            with patch.object(proxy_policy, "_read_os_system_proxy_snapshot", return_value=snapshot):
                async with application_http_client("https://denied.test", policy=controller.policy, timeout=5) as managed:
                    with pytest.raises(ApplicationNetworkDenied, match="destination"):
                        await managed.get("https://denied.test/via-a")
    finally:
        for server in servers:
            server.close()
        await asyncio.gather(*(server.wait_closed() for server in servers))
        proxy_policy.clear_system_proxy_cache()


def test_w4lm_07_pac_helpers_wss_normalization_and_empty_path_fallback():
    script = (
        "function FindProxyForURL(url, host) {\n"
        '  if (url.indexOf("https://") === 0 && dnsDomainIs(host, ".corp.example")) return "PROXY 10.0.0.1:8080; DIRECT";\n'
        '  if (isPlainHostName(host) || isInNet(host, "127.0.0.0", "255.0.0.0")) return "DIRECT";\n'
        '  return "PROXY 10.0.0.2:3128";\n'
        "}\n"
    )
    assert proxy_policy.evaluate_pac_script(script, "wss://api.corp.example/v1") == "http://10.0.0.1:8080"
    assert proxy_policy.evaluate_pac_script(script, "http://127.0.0.1:8000/test") == ""
    assert proxy_policy.evaluate_pac_script(script, "http://intranet/test") == ""
    assert proxy_policy.evaluate_pac_script(script, "https://public.example.org/test") == "http://10.0.0.2:3128"

    # Even with node unavailable (empty PATH), fallback JS engine still evaluates PAC branches accurately.
    with patch.object(proxy_policy.shutil, "which", return_value=None):
        assert proxy_policy.evaluate_pac_script(script, "wss://api.corp.example/v1") == "http://10.0.0.1:8080"
        assert proxy_policy.evaluate_pac_script(script, "http://127.0.0.1:8000/test") == ""


# ---------------------------------------------------------------------------
# 5. AUDIT261204-W8RS1-03: GCP credential_file propagated to auth subprocess
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "explicit_file,ambient_file,expected_token,expected_basename",
    [
        (False, True, "ambient-file-token", "ambient.json"),
        (True, True, "selected-file-token", "selected.json"),
        (True, False, "selected-file-token", "selected.json"),
    ],
)
async def test_w8rs1_03_gcp_credential_file_reaches_auth_subprocess_and_http(
    tmp_path, explicit_file, ambient_file, expected_token, expected_basename
):
    selected = tmp_path / "selected.json"
    ambient = tmp_path / "ambient.json"
    selected.write_text(json.dumps({"type": "service_account", "fixture_token": "selected-file-token"}))
    ambient.write_text(json.dumps({"type": "service_account", "fixture_token": "ambient-file-token"}))

    script = tmp_path / "fixture_auth.py"
    script.write_text(
        "import json, os, pathlib\n"
        'val = os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", "")\n'
        'pathlib.Path("observed.json").write_text(json.dumps({"basename": pathlib.Path(val).name if val else None}))\n'
        'print(json.loads(pathlib.Path(val).read_text())["fixture_token"] if val else "default-adc-token")\n',
        encoding="utf-8",
    )

    env = {
        k: v
        for k, v in os.environ.items()
        if k not in {"GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"}
    }
    if ambient_file:
        env["GOOGLE_APPLICATION_CREDENTIALS"] = str(ambient)

    with patch.dict(os.environ, env, clear=True):
        with endpoint() as (url, requests):
            config: dict = {
                "base_url": url,
                "auth": {"command": sys.executable, "args": [str(script)], "cwd": str(tmp_path)},
                "proxy_mode": "direct",
            }
            if explicit_file:
                config["credential_file"] = str(selected)
            settings = {"llm": {"provider": "gcp", "gcp": {"model": "gpt-6-astra"}}, "model_providers": {"gcp": config}}
            parsed = load_llm_settings(settings, cwd=tmp_path)
            assert parsed.provider == "gcp" and parsed.command_auth is not None
            if explicit_file:
                assert parsed.command_auth["env"]["GOOGLE_APPLICATION_CREDENTIALS"] == str(selected)
            else:
                assert "GOOGLE_APPLICATION_CREDENTIALS" not in parsed.command_auth.get("env", {})

            runtime = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=tmp_path)
            adapter = None
            try:
                await runtime.refresh_provider_auth("gcp")
                owner = runtime._gcp_auth()
                if explicit_file:
                    assert owner.request_auth.config["env"]["GOOGLE_APPLICATION_CREDENTIALS"] == str(selected)
                adapter = build_provider_adapter("gcp", "gpt-6-astra", model_runtime=runtime)
                assert await adapter.simple_chat([LLMMessage(role="user", content="side")]) == "AWS_RESULT"
                events = [ev async for ev in adapter.stream_chat([LLMMessage(role="user", content="main")])]
                assert any(ev.type == StreamEventType.TEXT_CHUNK and ev.content == "AWS_RESULT" for ev in events)
                assert len(requests) == 2
                auth_headers = [{k.lower(): v for k, v in hdrs.items()}["authorization"] for _, hdrs, _, _ in requests]
                assert auth_headers == [f"Bearer {expected_token}"] * 2
                observed = json.loads((tmp_path / "observed.json").read_text())
                assert observed["basename"] == expected_basename
            finally:
                if adapter is not None:
                    await adapter.aclose()
                runtime.retire()


def test_w8rs1_03_gcp_command_config_rejects_relative_credential_file(tmp_path):
    with pytest.raises(ValueError, match="absolute path"):
        gcp_command_config({"credential_file": "relative/sa.json"}, cwd=tmp_path)


@pytest.mark.asyncio
async def test_w8rs1_03_setup_gcp_provider_and_handler_refresh_runtime(tmp_path, monkeypatch):
    from backend.app_server.extended_handlers import AppServerExtendedHandlersMixin
    from backend.llm.gcp import GcpSetupError

    state = tmp_path / "state"
    state.mkdir()
    settings_file = state / "settings.json"
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "managed"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "requirements.toml"))
    monkeypatch.setattr("backend.config_helpers.STATE_ROOT", state, raising=False)
    monkeypatch.setattr("backend.config_helpers.SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr("backend.config.STATE_ROOT", state, raising=False)
    monkeypatch.setattr("backend.config.SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr("backend.config_layers.STATE_ROOT", state, raising=False)
    monkeypatch.setattr("backend.config_layers.SETTINGS_FILE", settings_file, raising=False)

    selected = tmp_path / "sa-setup.json"
    selected.write_text(json.dumps({"type": "service_account", "fixture_token": "setup-selected-token"}))
    auth_script = tmp_path / "setup_auth.py"
    auth_script.write_text(
        "import json, os, pathlib\n"
        'p = os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", "")\n'
        'assert p, "missing GOOGLE_APPLICATION_CREDENTIALS"\n'
        'print(json.loads(pathlib.Path(p).read_text())["fixture_token"])\n',
        encoding="utf-8",
    )
    settings_file.write_text(
        json.dumps(
            {
                "llm": {"provider": "gcp", "gcp": {"model": "gpt-6-astra"}},
                "model_providers": {
                    "gcp": {
                        "auth": {"command": sys.executable, "args": [str(auth_script)], "cwd": str(tmp_path)},
                    }
                },
            }
        )
    )

    # Empty string must be rejected rather than silently clearing.
    with pytest.raises(GcpSetupError) as exc_info:
        await setup_gcp_provider(project_id="demo-proj", location="us-central1", credential_file="", cwd=tmp_path)
    assert exc_info.value.reason == "credentialFileInvalid"

    # AppServer handler persists credentialFile, verifies auth command using it, and refreshes model_runtime.
    from backend.config import load_config_layer_stack

    runtime = ModelRuntime(
        settings_snapshot=load_config_layer_stack(cwd=tmp_path).effective_config(),
        provider_configs={},
        cwd=tmp_path,
    )
    try:
        assert "GOOGLE_APPLICATION_CREDENTIALS" not in runtime._gcp_auth().request_auth.config.get("env", {})

        class _Harness(AppServerExtendedHandlersMixin):
            def __init__(self, rt, ws):
                self.model_runtime = rt
                self.default_workspace = ws

        harness = _Harness(runtime, tmp_path)
        resp = await harness.handle_account_gcp_setup(
            {
                "projectId": "demo-proj",
                "location": "us-central1",
                "credentialFile": str(selected),
                "verifyAuthCommand": True,
            },
            None,  # type: ignore[arg-type]
        )
        assert resp == {}
        owner = runtime._gcp_auth()
        assert owner.request_auth.config["env"]["GOOGLE_APPLICATION_CREDENTIALS"] == str(selected.resolve())
        assert await owner.request_auth.token(force=True) == "setup-selected-token"

        # Clearing credential_file=None removes it cleanly from persisted settings and refreshed runtime.
        await harness.handle_account_gcp_setup(
            {
                "projectId": "demo-proj",
                "location": "us-central1",
                "credentialFile": None,
                "verifyAuthCommand": False,
            },
            None,  # type: ignore[arg-type]
        )
        assert "GOOGLE_APPLICATION_CREDENTIALS" not in runtime._gcp_auth().request_auth.config.get("env", {})
    finally:
        runtime.retire()


# ---------------------------------------------------------------------------
# 6. AUDIT261204-W11RPC-11: model_catalog_json workspace/config isolation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_w11rpc_11_model_catalog_json_isolated_across_workspaces_and_removal(tmp_path, monkeypatch):
    state = tmp_path / "state"
    state.mkdir()
    settings_file = state / "settings.json"
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "managed"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "requirements.toml"))
    monkeypatch.delenv("MINICODE_MAX_CONTEXT_TOKENS", raising=False)
    monkeypatch.setattr("backend.config_helpers.STATE_ROOT", state, raising=False)
    monkeypatch.setattr("backend.config_helpers.SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr("backend.config.STATE_ROOT", state, raising=False)
    monkeypatch.setattr("backend.config.SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr("backend.config_layers.STATE_ROOT", state, raising=False)
    monkeypatch.setattr("backend.config_layers.SETTINGS_FILE", settings_file, raising=False)
    clear_custom_model_catalog()

    model_slug = "gpt-6-astra"
    baseline_entry = responses_model_catalog_entry(model_slug)
    assert baseline_entry is not None
    baseline = baseline_entry.context_window
    assert baseline == 272_000

    workspaces = {name: tmp_path / name for name in ("a", "b", "c")}
    for ws in workspaces.values():
        (ws / ".minicode").mkdir(parents=True)

    settings = {
        "projects": {str(path): {"trust_level": "trusted"} for path in workspaces.values()},
        "llm": {
            "provider": "custom",
            "custom": {
                "base_url": "http://127.0.0.1:1/v1",
                "api_key": "catalog-fixture-key",
                "model": model_slug,
                "models": [model_slug],
                "wire_api": "responses",
                "proxy_mode": "direct",
            },
        },
    }
    (state / "settings.json").write_text(json.dumps(settings))

    def install(name: str, context: int) -> None:
        ws = workspaces[name]
        catalog_file = ws / "catalog.json"
        catalog_file.write_text(
            json.dumps(
                {
                    "models": [
                        {
                            "slug": model_slug,
                            "context_window": context,
                            "max_context_window": context,
                            "supported_reasoning_levels": ["low", "medium", "high", "xhigh", "max", "ultra"],
                            "default_reasoning_level": "low",
                        }
                    ]
                }
            )
        )
        (ws / ".minicode" / "config.toml").write_text(f"model_catalog_json = {json.dumps(str(catalog_file))}\n")

    async def assert_all_consumers(ws_name: str, expected_ctx: int, expected_has_catalog: bool) -> None:
        ws = workspaces[ws_name]
        cfg = load_config(cwd=ws, resolve_credentials=False)
        assert bool(cfg.custom_model_catalog) is expected_has_catalog
        runtime = ModelRuntime(
            settings_snapshot=cfg.config_layer_stack.effective_config(),
            provider_configs={},
            cwd=ws,
        )
        adapter = None
        try:
            model = runtime.get_model("custom", model_slug)
            assert model is not None
            adapter = build_provider_adapter("custom", model_slug, model_runtime=runtime)
            draft = await draft_model_selection(str(ws))
            assert cfg.llm.context_window == expected_ctx
            assert cfg.token_budget.total == expected_ctx
            assert model.context_window == expected_ctx
            assert adapter.capabilities.context_window == expected_ctx
            assert draft["context_window"] == expected_ctx
            # Global custom catalog must NEVER be polluted by workspace config loading.
            assert custom_model_catalog_snapshot() == {}
        finally:
            if adapter is not None:
                await adapter.aclose()
            runtime.retire()

    await assert_all_consumers("b", baseline, False)
    install("a", 120_000)
    await assert_all_consumers("a", 120_000, True)
    await assert_all_consumers("b", baseline, False)

    # Removing catalog config from A immediately restores baseline window.
    (workspaces["a"] / ".minicode" / "config.toml").unlink()
    await assert_all_consumers("a", baseline, False)

    # Loading workspace C must not pollute workspace B, and coexisting runtimes stay isolated.
    install("c", 240_000)
    await assert_all_consumers("c", 240_000, True)
    await assert_all_consumers("b", baseline, False)

    cfg_c = load_config(cwd=workspaces["c"], resolve_credentials=False)
    cfg_b = load_config(cwd=workspaces["b"], resolve_credentials=False)
    rt_c = ModelRuntime(settings_snapshot=cfg_c.config_layer_stack.effective_config(), provider_configs={}, cwd=workspaces["c"])
    rt_b = ModelRuntime(settings_snapshot=cfg_b.config_layer_stack.effective_config(), provider_configs={}, cwd=workspaces["b"])
    try:
        assert rt_c.get_model("custom", model_slug).context_window == 240_000
        assert rt_b.get_model("custom", model_slug).context_window == baseline
        # Refreshing rt_c without model_catalog_json immediately reverts it to baseline.
        rt_c.refresh(settings_snapshot=cfg_b.config_layer_stack.effective_config())
        assert rt_c.get_model("custom", model_slug).context_window == baseline
    finally:
        rt_c.retire()
        rt_b.retire()


# ---------------------------------------------------------------------------
# 7. AUDIT261205-CORE-017: gpt-6.1-terra request capabilities (verbosity + priority)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_core_017_terra_verbosity_and_priority_enter_real_http_requests(tmp_path, monkeypatch):
    settings_file = tmp_path / "settings.json"
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "managed"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "requirements.toml"))
    monkeypatch.delenv("MINICODE_MAX_CONTEXT_TOKENS", raising=False)
    monkeypatch.setattr("backend.config_helpers.STATE_ROOT", tmp_path, raising=False)
    monkeypatch.setattr("backend.config_helpers.SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr("backend.config.STATE_ROOT", tmp_path, raising=False)
    monkeypatch.setattr("backend.config.SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr("backend.config_layers.STATE_ROOT", tmp_path, raising=False)
    monkeypatch.setattr("backend.config_layers.SETTINGS_FILE", settings_file, raising=False)

    terra_caps = source_model_request_capabilities("gpt-6.1-terra")
    assert terra_caps["support_verbosity"] is True
    assert terra_caps["default_verbosity"] == "low"
    assert any(tier["id"] == "priority" for tier in terra_caps["service_tiers"])

    with endpoint() as (url, requests):
        for model_name, expected_verbosity, expected_tier in [
            ("gpt-6.1-sol", "high", "priority"),
            ("gpt-6.1-terra", "high", "priority"),
            ("unknown-fixture-model", None, None),
        ]:
            settings = {
                "model_verbosity": "high",
                "service_tier": "priority",
                "llm": {
                    "provider": "custom",
                    "custom": {
                        "base_url": url,
                        "api_key": "metadata-fixture-key",
                        "model": model_name,
                        "models": [model_name],
                        "wire_api": "responses",
                        "proxy_mode": "direct",
                    },
                },
            }
            (tmp_path / "settings.json").write_text(json.dumps(settings))
            cfg = load_config(cwd=None, resolve_credentials=False)
            runtime = ModelRuntime(
                settings_snapshot=cfg.config_layer_stack.effective_config(),
                provider_configs={},
                cwd=tmp_path,
            )
            adapter = create_session_llm(cfg, model_override=model_name, model_runtime=runtime)
            before = len(requests)
            try:
                assert await adapter.simple_chat([LLMMessage(role="user", content="side")]) == "AWS_RESULT"
                events = [ev async for ev in adapter.stream_chat([LLMMessage(role="user", content="main")])]
                assert any(ev.type is StreamEventType.DONE for ev in events)
                observed = requests[before:]
                assert len(observed) == 2
                for _, _, _, body in observed:
                    assert body["model"] == model_name
                    assert body.get("text", {}).get("verbosity") == expected_verbosity
                    assert body.get("service_tier") == expected_tier
                if model_name == "gpt-6.1-terra":
                    info = runtime.get_model("custom", model_name)
                    assert info is not None
                    assert info.context_window == 500_000
                    assert info.max_context_window == 872_000
            finally:
                await adapter.aclose()
                runtime.retire()

        # Default verbosity ("low") is emitted for gpt-6.1-terra when model_verbosity is omitted.
        default_settings = {
            "llm": {
                "provider": "custom",
                "custom": {
                    "base_url": url,
                    "api_key": "metadata-fixture-key",
                    "model": "gpt-6.1-terra",
                    "models": ["gpt-6.1-terra"],
                    "wire_api": "responses",
                    "proxy_mode": "direct",
                },
            },
        }
        (tmp_path / "settings.json").write_text(json.dumps(default_settings))
        cfg = load_config(cwd=None, resolve_credentials=False)
        runtime = ModelRuntime(
            settings_snapshot=cfg.config_layer_stack.effective_config(),
            provider_configs={},
            cwd=tmp_path,
        )
        adapter = create_session_llm(cfg, model_override="gpt-6.1-terra", model_runtime=runtime)
        before = len(requests)
        try:
            assert await adapter.simple_chat([LLMMessage(role="user", content="default verbosity")]) == "AWS_RESULT"
            body = requests[before][3]
            assert body["model"] == "gpt-6.1-terra"
            assert body.get("text", {}).get("verbosity") == "low"
            assert body.get("service_tier") is None
        finally:
            await adapter.aclose()
            runtime.retire()
