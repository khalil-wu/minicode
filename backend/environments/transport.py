"""One owned stdio child or WebSocket, with a single RPC reader above it."""
from __future__ import annotations

import asyncio
import ipaddress
import logging
import os
import signal
import subprocess
from contextlib import suppress
from dataclasses import dataclass

import psutil
from websockets.asyncio.client import connect
from websockets.uri import parse_uri

from backend.application_network import (
    application_http_ssl_context,
    application_network_policy,
    application_websocket_connect,
)
from backend.llm.proxy_policy import provider_proxy_url_for_base_url
from backend.runtime_env import shell_subprocess_env
from backend.subprocesses import signal_process_group

from .config import EnvironmentSpec, validate_websocket_headers

MAX_MESSAGE_BYTES = 64 * 1024 * 1024  # Source connection.rs stdio/WS ceiling.
STDIO_TERMINATION_GRACE_SECONDS = 2
STDIO_KILL_WAIT_SECONDS = 1.0
STDIO_STDERR_DRAIN_SECONDS = 1.0
NON_INHERITABLE_ENV_VARS = {
    "CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN", "NODE_REPL_AUTH_TOKEN", "CODEX_GUARDIAN_DECISIONS_API_KEY",
    "OPENAI_FEDERATION_RULE_ID", "OPENAI_IDENTITY_TOKEN_FILE", "OPENAI_WORKLOAD_IDENTITY_CONTEXT",
}
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class TransportCloseReceipt:
    kind: str
    exit_code: int | None = None
    forced: bool = False
    stderr_tail: bytes = b""
    cleanup_completed: bool = True
    cleanup_error: str = ""


class StdioTransport:
    def __init__(self, child: asyncio.subprocess.Process):
        self.child = child
        self.process_group_id: int | None = getattr(child, "pid", None)
        self._windows_root_process = None
        self._windows_tracked_processes: list[psutil.Process] = []
        if os.name == "nt" and isinstance(self.process_group_id, int) and self.process_group_id > 0:
            with suppress(Exception):
                root = psutil.Process(self.process_group_id)
                self._windows_root_process = root
                self._windows_tracked_processes = [root]
        self.stderr_tail = b""
        self.stderr_task = asyncio.create_task(self._drain_stderr(), name="executor-stderr")
        self.close_task: asyncio.Task[TransportCloseReceipt] | None = None

    async def _drain_stderr(self) -> None:
        while chunk := await self.child.stderr.read(8192):
            self.stderr_tail = (self.stderr_tail + chunk)[-8192:]
            logger.debug("exec-server stderr: %s", chunk.decode("utf-8", errors="replace"))

    async def recv(self) -> str:
        data = await self.child.stdout.readline()
        if not data:
            raise EOFError("exec-server stdio closed")
        return data.decode("utf-8")

    async def send(self, data: str) -> None:
        self.child.stdin.write(data.encode("utf-8") + b"\n")
        await self.child.stdin.drain()

    def _refresh_windows_tree(self) -> list[psutil.Process]:
        seen: dict[int, psutil.Process] = {}
        for process in self._windows_tracked_processes:
            with suppress(psutil.NoSuchProcess, psutil.AccessDenied):
                if process.is_running():
                    seen[process.pid] = process
                    for child in process.children(recursive=True):
                        seen.setdefault(child.pid, child)
        if self._windows_root_process is not None:
            with suppress(psutil.NoSuchProcess, psutil.AccessDenied):
                for child in self._windows_root_process.children(recursive=True):
                    seen.setdefault(child.pid, child)
        self._windows_tracked_processes = list(seen.values())
        return self._windows_tracked_processes

    def _process_group_alive(self) -> tuple[bool, str]:
        pgid = self.process_group_id
        if os.name == "nt":
            tracked = self._refresh_windows_tree()
            if not tracked:
                return self.child.returncode is None, ""
            _, alive = psutil.wait_procs(tracked, timeout=0)
            return bool(alive) or self.child.returncode is None, ""
        if not isinstance(pgid, int) or pgid <= 0:
            return self.child.returncode is None, ""
        try:
            return signal_process_group(pgid, 0), ""
        except (PermissionError, OSError, ValueError) as error:
            return True, f"failed to inspect exec-server process group {pgid}: {error}"

    async def _terminate_tree(self, *, force: bool) -> str:
        pgid = self.process_group_id
        if os.name == "nt":
            tracked = self._refresh_windows_tree()
            if force and isinstance(pgid, int) and pgid > 0:
                try:
                    killer = await asyncio.create_subprocess_exec(
                        "taskkill", "/pid", str(pgid), "/t", "/f",
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW,
                    )
                    await asyncio.wait_for(killer.wait(), timeout=5.0)
                except (OSError, TimeoutError):
                    pass
            for process in reversed(tracked):
                with suppress(psutil.NoSuchProcess, psutil.AccessDenied):
                    process.kill() if force else process.terminate()
            return ""
        if isinstance(pgid, int) and 0 < pgid <= 2**31 - 1:
            try:
                signal_process_group(pgid, signal.SIGKILL if force else signal.SIGTERM)
                return ""
            except (PermissionError, OSError) as error:
                if self.child.returncode is None:
                    with suppress(ProcessLookupError):
                        self.child.kill() if force else self.child.terminate()
                return f"failed to signal exec-server process group {pgid}: {error}"
        if self.child.returncode is None:
            with suppress(ProcessLookupError):
                self.child.kill() if force else self.child.terminate()
        return ""

    async def _close(self) -> TransportCloseReceipt:
        with suppress(Exception):
            self.child.stdin.close()
        forced = False
        cleanup_errors: list[str] = []
        loop = asyncio.get_running_loop()
        try:
            await asyncio.wait_for(asyncio.shield(self.child.wait()), STDIO_TERMINATION_GRACE_SECONDS)
        except TimeoutError:
            pass
        alive, _ = self._process_group_alive()
        if alive and self.child.returncode is not None:
            await asyncio.sleep(0.05)
            alive, _ = self._process_group_alive()
        if self.child.returncode is None or alive:
            forced = True
            if error := await self._terminate_tree(force=False):
                cleanup_errors.append(error)
            grace_deadline = loop.time() + STDIO_TERMINATION_GRACE_SECONDS
            while loop.time() < grace_deadline:
                if self.child.returncode is None:
                    with suppress(TimeoutError):
                        await asyncio.wait_for(asyncio.shield(self.child.wait()), timeout=0.05)
                else:
                    await asyncio.sleep(0.05)
                alive, _ = self._process_group_alive()
                if self.child.returncode is not None and not alive:
                    break
            else:
                if error := await self._terminate_tree(force=True):
                    cleanup_errors.append(error)
                if self.child.returncode is None:
                    with suppress(TimeoutError, Exception):
                        await asyncio.wait_for(asyncio.shield(self.child.wait()), timeout=STDIO_KILL_WAIT_SECONDS)
                kill_deadline = loop.time() + STDIO_KILL_WAIT_SECONDS
                while True:
                    alive, _ = self._process_group_alive()
                    if self.child.returncode is not None and not alive:
                        break
                    if loop.time() >= kill_deadline:
                        break
                    await asyncio.sleep(0.02)
        alive, probe_error = self._process_group_alive()
        if probe_error:
            cleanup_errors.append(probe_error)
        if self.child.returncode is None:
            cleanup_errors.append(f"executor stdio launcher did not exit (pgid={self.process_group_id})")
        if alive:
            cleanup_errors.append(
                f"executor stdio descendant processes remained alive (pgid={self.process_group_id})"
            )
        try:
            await asyncio.wait_for(asyncio.shield(self.stderr_task), STDIO_STDERR_DRAIN_SECONDS)
        except TimeoutError:
            self.stderr_task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await self.stderr_task
            cleanup_errors.append(f"executor stdio stderr drain timed out (pgid={self.process_group_id})")
        cleanup_error = "; ".join(dict.fromkeys(cleanup_errors))
        return TransportCloseReceipt(
            "stdio",
            self.child.returncode,
            forced,
            self.stderr_tail,
            cleanup_completed=not cleanup_error,
            cleanup_error=cleanup_error,
        )

    async def close(self) -> TransportCloseReceipt:
        if self.close_task is None:
            self.close_task = asyncio.create_task(self._close(), name="executor-stdio-close")
        return await asyncio.shield(self.close_task)


class WebSocketTransport:
    def __init__(self, websocket):
        self.websocket = websocket

    async def recv(self) -> str:
        data = await self.websocket.recv()
        return data.decode("utf-8") if isinstance(data, bytes) else data

    async def send(self, data: str) -> None:
        await self.websocket.send(data)

    async def close(self) -> TransportCloseReceipt:
        await self.websocket.close()
        await self.websocket.wait_closed()
        return TransportCloseReceipt("websocket")


async def open_transport(spec: EnvironmentSpec) -> StdioTransport | WebSocketTransport:
    if spec.program is not None:
        inherited = shell_subprocess_env(extra=spec.env, allow_process_control_overrides=True, vault_scope=None)
        child_env = {key: value for key, value in inherited.items()
                     if key.upper() not in NON_INHERITABLE_ENV_VARS}
        options = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {"start_new_session": True}
        child = await asyncio.create_subprocess_exec(
            spec.program, *spec.args, env=child_env, cwd=spec.cwd,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            limit=MAX_MESSAGE_BYTES + 1, **options,
        )
        return StdioTransport(child)
    parsed = parse_uri(spec.url)
    headers = validate_websocket_headers(
        spec.url,
        spec.http_headers,
        spec.auth_bearer_token,
    )

    def _is_loopback_destination(destination: object) -> bool:
        dest_host = getattr(destination, "host", None)
        if not dest_host:
            try:
                dest_host = parse_uri(str(destination)).host
            except Exception:
                dest_host = ""
        cleaned = str(dest_host or "").strip().strip("[]").lower()
        if cleaned == "localhost":
            return True
        try:
            return ipaddress.ip_address(cleaned).is_loopback
        except ValueError:
            return False

    def _destination_url(destination: object) -> str:
        if isinstance(destination, str):
            return destination
        dest_host = getattr(destination, "host", None)
        dest_port = getattr(destination, "port", None)
        dest_secure = getattr(destination, "secure", None)
        if isinstance(dest_host, str) and dest_host and isinstance(dest_secure, bool):
            scheme = "wss" if dest_secure else "ws"
            formatted_host = f"[{dest_host}]" if ":" in dest_host and not dest_host.startswith("[") else dest_host
            resource_name = str(getattr(destination, "resource_name", "") or "")
            if resource_name and not resource_name.startswith("/"):
                resource_name = "/" + resource_name
            default_port = 443 if dest_secure else 80
            port_part = f":{dest_port}" if isinstance(dest_port, int) and dest_port != default_port else ""
            return f"{scheme}://{formatted_host}{port_part}{resource_name}"
        return str(destination)

    def _resolve_proxy(destination: object) -> str | None:
        if _is_loopback_destination(destination):
            return None
        return provider_proxy_url_for_base_url(_destination_url(destination)) or None

    policy = application_network_policy()
    ws_kwargs: dict[str, object] = {
        "additional_headers": headers,
        "open_timeout": spec.connect_timeout_sec,
        "max_size": MAX_MESSAGE_BYTES,
        "ping_interval": 30,
    }
    if parsed.secure:
        ws_kwargs["ssl"] = application_http_ssl_context()
    websocket = await application_websocket_connect(
        spec.url,
        connect,
        policy=policy,
        proxy_resolver=_resolve_proxy,
        **ws_kwargs,
    )
    return WebSocketTransport(websocket)
