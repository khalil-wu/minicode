"""Real app-tool HTTP handlers and repository in a disposable audit directory.

Authentication and repository ownership are fixture boundaries. No real chat,
provider, desktop IPC, or external message is used. The TUI adapter case tests
the adapter directly, not registration of that adapter in a live application.
"""
import asyncio
import hashlib
import json
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from starlette.requests import Request
from backend.api import routes_app_tools as routes
from backend.conversations.repository import ConversationRepository
from backend.mcp.codex_app_tools import execute_codex_tui_tool
from backend.services import codex_app_tools_service as service


def request(body, path):
    raw = json.dumps(body).encode()
    async def receive():
        return {"type": "http.request", "body": raw, "more_body": False}
    return Request({"type": "http", "method": "POST", "path": path,
                    "headers": [(b"x-minicode-remote", b"0")]}, receive)


async def main():
    with tempfile.TemporaryDirectory(prefix="cross-thread-", dir=Path(__file__).parent) as temp:
        root = Path(temp)
        repo = ConversationRepository(root / "conversations")
        source = repo.create_conversation(title="fixture caller", memory_mode="disabled")
        target = repo.create_conversation(title="fixture receiver", memory_mode="disabled")
        meta = {"openai/threadId": source.id}
        calls = set()
        def profile(frame, event, _arg):
            if event == "call" and frame.f_code.co_filename.startswith(str(ROOT / "backend") + "/"):
                calls.add((str(Path(frame.f_code.co_filename).relative_to(ROOT)), frame.f_code.co_name))
        observations = []
        with patch.object(routes, "_require_auth", lambda _request: None), \
             patch.object(service, "_get_repository", lambda _repository=None: repo), \
             patch("backend.memory.settings.memory_settings_for_workspace",
                   lambda _root: SimpleNamespace(generate_memories=False)):
            for case in ("http_send", "mcp_create", "tui_adapter_send"):
                calls.clear()
                before_tasks = set(asyncio.all_tasks())
                sys.setprofile(profile)
                try:
                    if case == "http_send":
                        result = await routes.invoke_codex_app_tool_api(request({
                            "name": "send_message_to_thread",
                            "arguments": {"threadId": target.id, "prompt": "fixture follow-up"},
                            "_meta": meta,
                        }, "/api/internal/app-tools/call"))
                        assert result["ok"] and result["result"]["delivered"]
                        payload = result["result"]
                    elif case == "mcp_create":
                        result = await routes.streamable_http_codex_app_mcp(request({
                            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                            "params": {"name": "create_thread", "arguments": {"prompt": "fixture initial task"}, "_meta": meta},
                        }, "/mcp/codex-app"))
                        assert result["result"]["isError"] is False
                        payload = result["result"]["structuredContent"]
                    else:
                        payload = await execute_codex_tui_tool("send_message_to_thread", {
                            "threadId": target.id, "prompt": "fixture TUI follow-up"}, meta=meta, repository=repo)
                        assert payload["delivered"]
                finally:
                    sys.setprofile(None)
                record = repo.get_conversation(payload["threadId"])
                runtime_calls = sorted([f"{p}:{n}" for p, n in calls if p.startswith((
                    "backend/ws/", "backend/app_server/", "backend/agent/runtime", "backend/agent/loop",
                    "backend/services/official_agents", "backend/official_agents/"))])
                queue_files = list((root / "user-message-queue").rglob("*.json"))
                assert not runtime_calls and not queue_files
                assert set(asyncio.all_tasks()) == before_tasks
                assert record.transcript and record.transcript[-1]["role"] == "user"
                assert record.context_snapshot == {}
                observations.append({"case": case, "reported_success": True,
                    "repository_append_called": ("backend/conversations/repository.py", "append_transcript_message") in calls,
                    "stored_user_message_count": sum(row["role"] == "user" for row in record.transcript),
                    "stored_last_message_keys": sorted(record.transcript[-1]),
                    "stored_turn_tool_output": record.transcript[-1].get("turn_tool_output"),
                    "returned_turn_tool_output": payload["turnToolOutput"],
                    "context_snapshot": record.context_snapshot, "runtime_dispatch_calls": runtime_calls,
                    "new_async_tasks": 0, "durable_queue_files": len(queue_files),
                    "service_functions": sorted(n for p, n in calls if p == "backend/services/codex_app_tools_service.py")})

            denied = await routes.invoke_codex_app_tool_api(request({
                "name": "send_message_to_thread", "arguments": {"threadId": source.id, "prompt": "self control"}, "_meta": meta,
            }, "/api/internal/app-tools/call"))
            assert denied["ok"] is False and denied["error"]["code"] == "ERR_SELF_SEND"

        paths = ["backend/api/routes_app_tools.py", "backend/services/codex_app_tools_service.py",
                 "backend/conversations/repository.py", "backend/conversations/public_projection.py",
                 "backend/mcp/codex_app_tools.py", "backend/plugins/bundled/codex-app-tools/server.mjs"]
        output = {"cases": observations, "self_send_control": denied,
            "hashes": {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() for p in paths},
            "scope": __doc__ + " Call tracing covers awaited production call chains and task creation; it is not a live provider or Electron test. Temporary repository is deleted after execution."}
        Path(__file__).with_suffix(".json").write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps(output, ensure_ascii=False, indent=2))


asyncio.run(main())
