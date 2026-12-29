"""Flat command handler dispatch for WebSocket sessions.

Each domain module exports a HANDLERS dict mapping command names to
standalone async functions with signature: (session, data) -> bool.
"""
from __future__ import annotations

from functools import partial
from typing import Any, Callable, TYPE_CHECKING

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession

from backend.ws.handlers.terminal import HANDLERS as _terminal
from backend.ws.handlers.mcp import HANDLERS as _mcp
from backend.ws.handlers.session import HANDLERS as _session
from backend.ws.handlers.workspace import HANDLERS as _workspace
from backend.ws.handlers.conversation import HANDLERS as _conversation
from backend.ws.handlers.checkpoint import HANDLERS as _checkpoint
from backend.ws.handlers.subagent import HANDLERS as _subagent
from backend.ws.handlers.inspector import HANDLERS as _inspector
from backend.ws.handlers.model import HANDLERS as _model
from backend.ws.handlers.artifact import HANDLERS as _artifact
from backend.ws.handlers.approval_diff import HANDLERS as _approval_diff
from backend.ws.handlers.user_message_queue import HANDLERS as _user_message_queue
from backend.ws.handlers.interrupt import HANDLERS as _interrupt
from backend.ws.handlers.skills import HANDLERS as _skills
from backend.ws.handlers.commands import HANDLERS as _commands
from backend.ws.handlers.diff import HANDLERS as _diff
from backend.ws.handlers.preview import HANDLERS as _preview
from backend.ws.handlers.code_review import HANDLERS as _code_review
from backend.ws.handlers.guardian import HANDLERS as _guardian
from backend.ws.handlers.sidebar import HANDLERS as _sidebar
from backend.ws.handlers.realtime import HANDLERS as _realtime
from backend.ws.handlers.memory import HANDLERS as _memory
from backend.ws.handlers.elicitation import HANDLERS as _elicitation
from backend.ws.handlers.thread_sample import HANDLERS as _sample

def _merge_domain_handlers(
    domains: tuple[tuple[str, dict[str, Callable[..., Any]]], ...],
) -> dict[str, Callable[..., Any]]:
    """Flatten the domain tables, refusing to let one shadow another.

    A duplicated command name would silently give one dispatcher two owners and
    the merge order would decide which one runs.
    """
    merged: dict[str, Callable[..., Any]] = {}
    owners: dict[str, str] = {}
    for domain, handlers in domains:
        for command, handler in handlers.items():
            if command in merged:
                raise RuntimeError(
                    f"WebSocket command '{command}' is registered by both "
                    f"'{owners[command]}' and '{domain}'"
                )
            merged[command] = handler
            owners[command] = domain
    return merged


HANDLERS: dict[str, Callable[..., Any]] = _merge_domain_handlers(
    (
        ("terminal", _terminal),
        ("mcp", _mcp),
        ("session", _session),
        ("workspace", _workspace),
        ("conversation", _conversation),
        ("checkpoint", _checkpoint),
        ("subagent", _subagent),
        ("inspector", _inspector),
        ("model", _model),
        ("artifact", _artifact),
        ("approval_diff", _approval_diff),
        ("user_message_queue", _user_message_queue),
        ("interrupt", _interrupt),
        ("skills", _skills),
        ("commands", _commands),
        ("diff", _diff),
        ("preview", _preview),
        ("code_review", _code_review),
        ("guardian", _guardian),
        ("sidebar", _sidebar),
        ("realtime", _realtime),
        ("memory", _memory),
        ("elicitation", _elicitation),
        ("sample", _sample),
    )
)


def register_domain_handlers(session: "WebSocketSession") -> None:
    for cmd, fn in HANDLERS.items():
        session.command_registry.register(cmd, partial(fn, session))
