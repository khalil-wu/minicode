"""Execute unchanged production producer/serializer functions with memory fixtures.

The complete WebSocketSession.send_event and durable dispatcher are source-audited,
not executed here. No imports of application startup, filesystem repositories,
network services, or audio runtimes are performed.
"""
from __future__ import annotations

import ast
import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from pydantic import BaseModel, ConfigDict, ValidationError
from pydantic.alias_generators import to_camel

ROOT = Path(__file__).resolve().parents[4]
sources = {}
ranges = {}


def select(path, name, class_name=None):
    source = (ROOT / path).read_text()
    sources[path] = hashlib.sha256((ROOT / path).read_bytes()).hexdigest()
    tree = ast.parse(source)
    nodes = tree.body
    if class_name:
        nodes = next(n for n in nodes if isinstance(n, ast.ClassDef) and n.name == class_name).body
    node = next(n for n in nodes if getattr(n, "name", None) == name)
    start = min([node.lineno] + [x.lineno for x in getattr(node, "decorator_list", [])])
    ranges[path + ":" + (class_name + "." if class_name else "") + name] = [start, node.end_lineno]
    return node


def execute(nodes, env):
    tree = ast.Module(body=[ast.ImportFrom(module="__future__", names=[ast.alias(name="annotations")], level=0), *nodes], type_ignores=[])
    exec(compile(ast.fix_missing_locations(tree), "<unchanged-production-ast>", "exec"), env)


env = {"dataclass": dataclass, "field": field, "Any": Any, "ServerEventType": str,
       "datetime": datetime, "timezone": timezone, "BaseModel": BaseModel,
       "ConfigDict": ConfigDict, "to_camel": to_camel, "ValidationError": ValidationError}
event_node = select("backend/agent/message.py", "AgentEvent")
del ranges["backend/agent/message.py:AgentEvent"]
event_node.body = [n for n in event_node.body if isinstance(n, ast.AnnAssign)] + [
    select("backend/agent/message.py", "command_result", "AgentEvent"),
    select("backend/agent/message.py", "to_ws_message", "AgentEvent"),
]
execute([event_node,
         select("backend/realtime/protocol.py", "SourceParams"),
         select("backend/realtime/protocol.py", "Thread"),
         select("backend/ws/permission_runtime.py", "emit_command_result", "SessionPermissionRuntimeMixin"),
         select("backend/ws/handler.py", "_build_ws_payload", "WebSocketSession"),
         select("backend/ws/event_outbox.py", "_envelope", "EventOutbox"),
         select("backend/ws/command_results.py", "emit_command_error")], env)
env["COMMAND_PARAMS"] = {"stop": env["Thread"]}


async def to_thread_fixture(fn, *args):
    return fn(*args)


env["to_thread_cancel_safe"] = to_thread_fixture
env["thread_runtime"] = lambda session, thread: session.runtime_owner
execute([select("backend/ws/handlers/realtime.py", "handle_realtime")], env)


async def scenario(found):
    frames = []
    closed = []

    async def close():
        closed.append(True)

    class Session:
        emit_command_result = env["emit_command_result"]
        _build_ws_payload = env["_build_ws_payload"]

        async def send_event(self, event):
            # Actual producer + serializer, with transport metadata as a fixture.
            # The full send_event enrichment code is verified separately in source.
            payload = self._build_ws_payload(event)
            payload["client_command_id"] = "memory-command"
            payload["conversation_id"] = "memory-thread"
            frames.append(env["_envelope"](envelope, payload))

    envelope = SimpleNamespace(_event_seq=0, session_id="memory-session", _instance_id="memory-instance")
    session = Session()
    session.conversation_repo = SimpleNamespace(get_conversation_summary=lambda tid: {"id": tid} if found else None)
    session.runtime_owner = SimpleNamespace(realtime_runtime=SimpleNamespace(aclose=close))
    await env["handle_realtime"](session, {"threadId": "memory-thread", "conversation_id": "memory-thread", "client_command_id": "memory-command"}, operation="stop")
    return {"frames": frames, "closedCount": len(closed)}


async def main():
    result = {"success": await scenario(True), "missingThread": await scenario(False), "sourceHashes": sources,
              "selectedAstRanges": ranges, "boundaries": "Memory repository/runtime/transport; unchanged producer and serializer methods; no complete WS dispatcher or network E2E."}
    assert result["success"]["closedCount"] == 1
    assert result["success"]["frames"][0]["command"] == "thread/realtime/stop"
    assert result["missingThread"]["frames"][0]["level"] == "error"
    print(json.dumps(result, ensure_ascii=False))


asyncio.run(main())
