"""Official JavaScript SDK hosts with an owned process and native sessions."""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
import shutil
import signal

from backend.agent.message import AgentEvent
from backend.atomic_io import await_task_despite_cancellation
from backend.official_agents.transport import AgentProtocolError, JsonRpcClient, await_client_response

_BRIDGE = Path(__file__).with_name("node") / "bridge.mjs"
_DESCENDANT_QUERY_TIMEOUT = 2.0
_LOGOUT_TIMEOUT = 30.0


def _bridge_spec(spec: dict) -> dict:
    raw_env = spec.get("env")
    env = dict(raw_env) if raw_env is not None else dict(os.environ)
    command_override = str(spec.get("command") or "").strip()
    editor_node = str(env.get("MINICODE_EDITOR_NODE") or "").strip()
    valid_override = (
        spec.get("provider") == "cursor"
        and bool(command_override)
        and command_override != editor_node
        and Path(command_override).is_file()
        and os.access(command_override, os.X_OK)
    )
    valid_editor_node = (
        bool(editor_node)
        and Path(editor_node).is_file()
        and os.access(editor_node, os.X_OK)
    )
    path_node = shutil.which("node", path=env.get("PATH"))
    if valid_override:
        node = command_override
        env.pop("ELECTRON_RUN_AS_NODE", None)
    elif valid_editor_node:
        node = editor_node
        env["ELECTRON_RUN_AS_NODE"] = "1"
    else:
        node = path_node
        env.pop("ELECTRON_RUN_AS_NODE", None)
    if not node:
        raise AgentProtocolError("官方 SDK 智能体需要本机安装 Node.js 22.13 或更高版本。", safe=True)
    return {"command": node, "args": [str(_BRIDGE)], "env": env, "cwd": spec.get("cwd")}


def _snapshot_descendants_sync(pid: int) -> dict[int, float]:
    """Capture descendant PIDs alongside their process creation timestamps."""
    try:
        import psutil
    except ImportError:
        return {}
    result: dict[int, float] = {}
    try:
        parent = psutil.Process(pid)
        for child in parent.children(recursive=True):
            try:
                result[child.pid] = float(child.create_time())
            except (psutil.NoSuchProcess, psutil.AccessDenied, OSError):
                continue
    except (psutil.NoSuchProcess, psutil.AccessDenied, OSError):
        return {}
    return result


async def _descendants(pid: int) -> dict[int, float]:
    """Remember detached SDK children with create-time identity before their parent can disappear."""
    if os.name == "nt":
        return {}
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(_snapshot_descendants_sync, pid),
            timeout=_DESCENDANT_QUERY_TIMEOUT,
        )
    except (TimeoutError, OSError):
        return {}


def _kill_verified_descendants_sync(descendants: dict[int, float]) -> None:
    """Terminate only still-live descendants matching their recorded create_time (prevents PID reuse)."""
    if not descendants or os.name == "nt":
        return
    try:
        import psutil
    except ImportError:
        psutil = None
    for pid, expected_create_time in sorted(descendants.items(), reverse=True):
        try:
            if psutil is not None:
                proc = psutil.Process(pid)
                if not proc.is_running():
                    continue
                if expected_create_time > 0 and abs(float(proc.create_time()) - expected_create_time) >= 1.0:
                    continue
                proc.kill()
            else:
                os.kill(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            continue
        except Exception:
            continue


async def _close_bridge(client: JsonRpcClient):
    process = client.process
    descendants: dict[int, float] = {}
    if process and process.returncode is None:
        descendants = await _descendants(process.pid)
    graceful_exit = False
    try:
        if process and process.returncode is None:
            try:
                await client.notify("cancel")
                await asyncio.wait_for(process.wait(), 2)
                graceful_exit = process.returncode is not None
            except (TimeoutError, AgentProtocolError, BrokenPipeError, ConnectionResetError, OSError):
                pass
            if os.name != "nt" and process.returncode is None:
                descendants.update(await _descendants(process.pid))
            if os.name == "nt" and process.returncode is None:
                try:
                    killer = await asyncio.create_subprocess_exec(
                        "taskkill", "/PID", str(process.pid), "/T", "/F",
                        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
                    )
                    await asyncio.wait_for(killer.wait(), timeout=5.0)
                except (TimeoutError, OSError):
                    pass
    finally:
        try:
            await client.close()
        except Exception:
            pass
        # Muse owns a detached process group; killing only the Node group is not
        # enough after an interrupted handshake or a stalled SDK shutdown.
        # Verify create_time identity before signaling so reused PIDs are never killed.
        if descendants:
            try:
                await asyncio.to_thread(_kill_verified_descendants_sync, descendants)
            except Exception:
                pass


def _agent_event(row: dict) -> AgentEvent | None:
    kind, item_id = row.get("kind"), str(row.get("id") or "").strip()
    if kind in {"text_start", "text_delta", "text_end", "tool_start", "tool_output", "tool_end"} and not item_id:
        return None
    if kind == "text_start":
        return AgentEvent.agent_message_started(item_id=item_id)
    if kind == "text_delta":
        delta = str(row.get("text") or "")
        return AgentEvent.agent_message_delta(delta, item_id=item_id) if delta else None
    if kind == "text_end":
        return AgentEvent.agent_message_completed(
            str(row.get("text") or ""), item_id=item_id,
            source=row.get("source", "model_final"), status=row.get("status", "completed"),
        )
    if kind == "thinking":
        lifecycle = str(row.get("lifecycle") or "delta").strip().lower()
        text = str(row.get("text") or "")
        if lifecycle == "delta" and not text:
            return None
        return AgentEvent.thinking_chunk(
            text, item_id=item_id,
            source="model_reasoning", lifecycle=lifecycle,
        )
    if kind == "tool_start":
        args = row.get("args") if isinstance(row.get("args"), dict) else {}
        return AgentEvent.tool_call(item_id, str(row.get("name") or "tool"), args)
    if kind == "tool_output":
        text = str(row.get("text") or "")
        if not text:
            return None
        return AgentEvent.tool_output_delta(item_id, text, stream=row.get("stream", "stdout"))
    if kind == "tool_end":
        raw_status = str(row.get("status") or "").strip().lower()
        if raw_status in {"completed", "finished", "ok", ""}:
            normalized_status = "failed" if row.get("is_error") else "success"
        elif raw_status in {"success", "failed", "blocked", "partial", "timeout", "cancelled"}:
            normalized_status = raw_status
        else:
            normalized_status = "failed" if row.get("is_error") else "success"
        return AgentEvent.tool_result(
            item_id, str(row.get("text") or ""),
            is_error=bool(row.get("is_error")) or normalized_status == "failed",
            status=normalized_status,
        )
    return None


def _usage(provider: str, usage: dict) -> dict:
    if not usage or "input_tokens" in usage:
        return usage
    mapping = {"inputTokens": "input_tokens", "outputTokens": "output_tokens",
               "cacheReadTokens": "cache_read_input_tokens", "cacheWriteTokens": "cache_creation_input_tokens",
               "reasoningTokens": "reasoning_output_tokens"}
    if provider in {"cursor", "muse"}:
        return {target: usage[source] for source, target in mapping.items() if source in usage}
    return usage


async def _invoke_sdk(provider: str, spec: dict, *, action="run", prompt="", model="",
                      session_id="", emit=None, approve=None, save_session=None, on_url=None) -> dict:
    client = JsonRpcClient(_bridge_spec(spec))
    try:
        await client.start()
        await client.notify("start", {
            "provider": provider, "action": action, "spec": spec,
            "prompt": prompt, "model": model, "session_id": session_id,
        })
        while True:
            row = await client.notifications.get()
            method, data = row.get("method"), row.get("params", {})
            if method == "bridge/done":
                if isinstance(data.get("usage"), dict):
                    data["usage"] = _usage(provider, data["usage"])
                return data
            if method in {"bridge/error", "_transport/closed"}:
                raise AgentProtocolError(
                    data.get("message") or "Official SDK connection failed",
                    safe=bool(method == "bridge/error" and data.get("safe")),
                )
            if method == "bridge/session" and save_session:
                session_token = data.get("id") if isinstance(data, dict) else None
                if isinstance(session_token, str) and session_token:
                    await save_session(session_token)
            elif method == "bridge/url" and on_url:
                auth_url = data.get("url") if isinstance(data, dict) else None
                if isinstance(auth_url, str) and auth_url:
                    await on_url(auth_url)
            elif method == "bridge/event" and emit:
                if isinstance(data, dict):
                    event = _agent_event(data)
                    if event:
                        await emit(event)
            elif method == "bridge/approve":
                request_id = row.get("id") if isinstance(row, dict) else None
                if request_id is None:
                    continue
                params_dict = data if isinstance(data, dict) else {}
                answer = (
                    await await_client_response(client, approve(params_dict.get("name", "tool"), params_dict))
                    if approve
                    else {"action": "reject"}
                )
                await client.respond(request_id, answer)
    finally:
        cleanup_task = asyncio.create_task(_close_bridge(client), name="sdk-bridge-close")
        await await_task_despite_cancellation(cleanup_task)


async def run_cursor(spec: dict, **kwargs) -> dict:
    return await _invoke_sdk("cursor", spec, **kwargs)


async def run_muse(spec: dict, **kwargs) -> dict:
    return await _invoke_sdk("muse", spec, **kwargs)


async def probe_cursor(spec: dict) -> dict:
    return await asyncio.wait_for(_invoke_sdk("cursor", spec, action="probe"), 30)


async def probe_muse(spec: dict) -> dict:
    return await asyncio.wait_for(_invoke_sdk("muse", spec, action="probe"), 30)


async def start_cursor_login(spec: dict, on_url) -> dict:
    return await _invoke_sdk("cursor", spec, action="login", on_url=on_url)


async def logout_cursor(spec: dict) -> dict:
    return await asyncio.wait_for(_invoke_sdk("cursor", spec, action="logout"), _LOGOUT_TIMEOUT)
