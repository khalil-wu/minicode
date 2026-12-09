"""Command-backed bearer credentials, following Source's external bearer owner."""
from __future__ import annotations

import asyncio
from collections.abc import Callable, Mapping
from contextlib import contextmanager, suppress
from contextvars import ContextVar
from copy import deepcopy
import os
from pathlib import Path
import signal
import subprocess
import time
from typing import Literal

import anyio
import httpx

from backend.application_network import application_network_policy

AuthRecoveryListener = Callable[[Literal["started", "completed"], str, str], object]
_AUTH_RECOVERY_LISTENER: ContextVar[AuthRecoveryListener | None] = ContextVar(
    "minicode_auth_recovery_listener", default=None
)
_COMMAND_AUTH_REQUEST_STATE = "minicode.command_auth"


@contextmanager
def bind_auth_recovery_listener(listener: AuthRecoveryListener | None):
    """Bind a task-scoped listener for modelProvider/authRecovery* notifications."""
    token = _AUTH_RECOVERY_LISTENER.set(listener)
    try:
        yield
    finally:
        _AUTH_RECOVERY_LISTENER.reset(token)


def notify_auth_recovery(
    phase: Literal["started", "completed"],
    *,
    provider: str,
    message: str,
) -> None:
    """Invoke any bound task-scoped auth-recovery listener without raising."""
    listener = _AUTH_RECOVERY_LISTENER.get()
    if listener is None:
        return
    try:
        result = listener(phase, str(provider or "").strip() or "provider", str(message or "").strip())
        if asyncio.iscoroutine(result):
            try:
                asyncio.get_running_loop().create_task(result)
            except RuntimeError:
                result.close()
    except Exception:
        pass


def command_auth_config(value, *, cwd: Path) -> dict:
    if not isinstance(value, Mapping):
        raise ValueError("Provider auth config must be a mapping")
    command = value.get("command")
    args = value.get("args", [])
    timeout = value.get("timeout_ms", 5000)
    interval = value.get("refresh_interval_ms", 300000)
    raw_env = value.get("env")
    if not isinstance(command, str) or not command.strip():
        raise ValueError("Provider auth command must be a non-empty string")
    if not isinstance(args, list) or any(not isinstance(arg, str) for arg in args):
        raise ValueError("Provider auth args must contain strings")
    if type(timeout) is not int or timeout <= 0:
        raise ValueError("Provider auth timeout_ms must be a positive integer")
    if type(interval) is not int or interval < 0:
        raise ValueError("Provider auth refresh_interval_ms must be a non-negative integer")
    env_map: dict[str, str] = {}
    if raw_env is not None:
        if not isinstance(raw_env, Mapping) or any(
            not isinstance(k, str) or not isinstance(v, str) for k, v in raw_env.items()
        ):
            raise ValueError("Provider auth env must be a string-to-string mapping")
        env_map = {str(k): str(v) for k, v in raw_env.items()}
    raw_cwd = value.get("cwd")
    if raw_cwd is None:
        directory = Path(cwd).expanduser()
    elif isinstance(raw_cwd, (str, Path)):
        directory = Path(raw_cwd).expanduser()
    else:
        raise ValueError("Provider auth cwd must be a path string")
    if not directory.is_absolute():
        directory = cwd / directory
    program = Path(command)
    if not program.is_absolute() and len(program.parts) > 1:
        command = str(directory / program)
    config = {
        "command": command,
        "args": list(args),
        "timeout_ms": timeout,
        "refresh_interval_ms": interval,
        "cwd": str(directory),
    }
    if env_map:
        config["env"] = env_map
    return config


class CommandBearerAuth(httpx.Auth):
    """One captured command and token cache shared by runtime and HTTP requests."""

    def __init__(self, config: dict, *, network_policy=None, provider_id: str = ""):
        self.config = deepcopy(config)
        self.network_policy = network_policy if network_policy is not None else application_network_policy()
        self.provider_id = str(provider_id or "").strip()
        self._lock = asyncio.Lock()
        self._token: str | None = None
        self._fetched_at = 0.0
        self._generation = 0

    def with_network_policy(self, policy):
        if (self.network_policy.controller is policy.controller
                and self.network_policy.generation == policy.generation):
            return self
        return CommandBearerAuth(self.config, network_policy=policy, provider_id=self.provider_id)

    async def _token_with_generation(
        self,
        *,
        rejected_generation: int | None = None,
        force: bool = False,
    ) -> tuple[str, int]:
        permit = self.network_policy.acquire_for_unsupported_sdk()

        async def resolve() -> tuple[str, int]:
            async with self._lock:
                interval = self.config["refresh_interval_ms"] / 1000
                if self._token is not None and not force:
                    if rejected_generation is not None:
                        if rejected_generation != self._generation:
                            return self._token, self._generation
                    elif interval == 0 or time.monotonic() - self._fetched_at < interval:
                        return self._token, self._generation
                # Once rejected/expired, a failed refresh cannot republish that token.
                self._token = None
                self._token = await self._run()
                self._fetched_at = time.monotonic()
                self._generation += 1
                return self._token, self._generation

        return await permit.run(resolve)

    async def token(self, *, rejected_generation: int | None = None, force: bool = False) -> str:
        tok, _gen = await self._token_with_generation(
            rejected_generation=rejected_generation,
            force=force,
        )
        return tok

    async def _run(self) -> str:
        extra_env = self.config.get("env")
        spawn_env = {**os.environ, **extra_env} if isinstance(extra_env, Mapping) and extra_env else None
        popen_kwargs: dict = (
            {"creationflags": subprocess.CREATE_NO_WINDOW}
            if os.name == "nt"
            else {"start_new_session": True}
        )
        process = await asyncio.create_subprocess_exec(
            self.config["command"],
            *self.config["args"],
            cwd=self.config["cwd"],
            env=spawn_env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            **popen_kwargs,
        )
        try:
            stdout, stderr = await asyncio.wait_for(process.communicate(), self.config["timeout_ms"] / 1000)
        except TimeoutError:
            raise TimeoutError(f"Provider auth command timed out after {self.config['timeout_ms']} ms") from None
        finally:
            if process.returncode is None:
                with anyio.CancelScope(shield=True):
                    if os.name != "nt" and process.pid:
                        with suppress(ProcessLookupError, PermissionError, OSError):
                            os.killpg(process.pid, signal.SIGKILL)
                    with suppress(Exception):
                        process.kill()
                    for pipe in (process.stdout, process.stderr):
                        transport = getattr(pipe, "_transport", None)
                        if transport is not None:
                            with suppress(Exception):
                                transport.close()
                    with suppress(Exception):
                        await asyncio.wait_for(process.wait(), timeout=2.0)
        if process.returncode != 0:
            detail = stderr.decode("utf-8", errors="replace").strip()
            raise OSError(f"Provider auth command exited with {process.returncode}" + (f": {detail}" if detail else ""))
        try:
            token = stdout.decode("utf-8").strip()
        except UnicodeDecodeError:
            raise ValueError("Provider auth command wrote non-UTF-8 data") from None
        if not token:
            raise ValueError("Provider auth command produced an empty token")
        if any(ch in token for ch in ("\r", "\n", "\x00")):
            raise ValueError("Provider auth command must produce a single-line token")
        return token

    async def recover_from_unauthorized(self, request: httpx.Request) -> bool:
        """Refresh the captured request owner, following Source ExternalRefresh.

        See NOTICE.source-command-auth-recovery. The rejected generation stays
        in host-owned extensions, never in provider headers or the request body.
        """
        state = request.extensions.get(_COMMAND_AUTH_REQUEST_STATE)
        if not isinstance(state, tuple) or len(state) != 2 or state[0] is not self:
            return False
        self.network_policy.acquire(str(request.url)).check()
        provider_label = self.provider_id or "custom"
        notify_auth_recovery(
            "started",
            provider=provider_label,
            message=f"Refreshing {provider_label} authentication credentials...",
        )
        refreshed, generation = await self._token_with_generation(rejected_generation=state[1])
        notify_auth_recovery(
            "completed",
            provider=provider_label,
            message=f"Refreshed {provider_label} authentication credentials.",
        )
        request.headers["authorization"] = "Bearer " + refreshed
        request.extensions[_COMMAND_AUTH_REQUEST_STATE] = (self, generation)
        return True

    async def async_auth_flow(self, request):
        self.network_policy.acquire(str(request.url)).check()
        tok, generation = await self._token_with_generation()
        request.headers["authorization"] = "Bearer " + tok
        request.extensions[_COMMAND_AUTH_REQUEST_STATE] = (self, generation)
        response = yield request
        if response.status_code == 401:
            await response.aread()
            if await self.recover_from_unauthorized(request):
                yield request
