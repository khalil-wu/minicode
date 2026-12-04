"""Codex-aligned legacy `notify` external command runner (`agent-turn-complete`).

Mirrors `codex-rs/hooks/src/legacy_notify.rs`:
- Builds the exact kebab-case `agent-turn-complete` JSON payload.
- Appends the serialized JSON as the final argv element of the configured
  `notify = [...]` command.
- Scrubs non-inheritable credential environment variables via
  `sanitized_subprocess_env` before spawning.
- Spawns non-blocking with stdin/stdout/stderr redirected to `DEVNULL` and
  treats launch errors as non-fatal (`FailedContinue`).
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
import json
import logging
import os
from pathlib import Path
import subprocess
from typing import Any

from backend.runtime_env import (
    _is_sensitive_env_name,
    _scrub_non_inheritable_env,
    sanitized_subprocess_env,
)

logger = logging.getLogger(__name__)


def build_legacy_notify_payload(
    *,
    thread_id: str,
    turn_id: str,
    cwd: str | Path,
    client: str | None = None,
    input_messages: Sequence[str] = (),
    last_assistant_message: str | None = None,
) -> dict[str, Any]:
    """Build the exact kebab-case `UserNotification::AgentTurnComplete` payload."""
    payload: dict[str, Any] = {
        "type": "agent-turn-complete",
        "thread-id": str(thread_id or ""),
        "turn-id": str(turn_id or ""),
        "cwd": str(cwd or ""),
        "input-messages": [str(item) for item in input_messages if item is not None],
        "last-assistant-message": (
            str(last_assistant_message) if last_assistant_message is not None else None
        ),
    }
    if client is not None and str(client):
        payload["client"] = str(client)
    return payload


def legacy_notify_json(
    *,
    thread_id: str,
    turn_id: str,
    cwd: str | Path,
    client: str | None = None,
    input_messages: Sequence[str] = (),
    last_assistant_message: str | None = None,
) -> str:
    """Serialize the `agent-turn-complete` payload to compact JSON."""
    payload = build_legacy_notify_payload(
        thread_id=thread_id,
        turn_id=turn_id,
        cwd=cwd,
        client=client,
        input_messages=input_messages,
        last_assistant_message=last_assistant_message,
    )
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


def dispatch_legacy_notify(
    argv: Sequence[str] | None,
    *,
    thread_id: str,
    turn_id: str,
    cwd: str | Path,
    client: str | None = None,
    input_messages: Sequence[str] = (),
    last_assistant_message: str | None = None,
    env: Mapping[str, str] | None = None,
) -> bool:
    """Spawn the configured `notify` command non-blocking with scrubbed env.

    Returns `True` when a process was spawned, `False` when skipped or failed.
    Never raises so turn completion is never blocked or aborted by a notify command.
    """
    if not argv:
        return False
    command = [str(part) for part in argv]
    if not command or not command[0].strip():
        return False
    payload_json = legacy_notify_json(
        thread_id=thread_id,
        turn_id=turn_id,
        cwd=cwd,
        client=client,
        input_messages=input_messages,
        last_assistant_message=last_assistant_message,
    )
    full_argv = [*command, payload_json]
    if env is None:
        clean_env = sanitized_subprocess_env()
    else:
        clean_env = {
            str(k): str(v)
            for k, v in env.items()
            if not _is_sensitive_env_name(str(k))
        }
        _scrub_non_inheritable_env(clean_env)
    resolved_cwd: str | None = None
    if cwd:
        candidate = Path(str(cwd))
        if candidate.is_dir():
            resolved_cwd = str(candidate)
    popen_kwargs: dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "env": clean_env,
        "cwd": resolved_cwd,
        "close_fds": os.name != "nt",
    }
    if os.name == "nt":
        popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    else:
        popen_kwargs["start_new_session"] = True
    try:
        subprocess.Popen(full_argv, **popen_kwargs)
        return True
    except Exception as exc:
        logger.warning(
            "legacy_notify command %r failed to spawn for thread %s turn %s: %s",
            command[0],
            thread_id,
            turn_id,
            exc,
        )
        return False
