"""Real HTTP/MCP handlers, preflight and repository against a disposable Git repo.

Auth, repository ownership and user preference file paths are fixture boundaries.
No real chat, configured worktree, runtime execution or external service is changed.
"""
import asyncio
import hashlib
import json
import subprocess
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
from backend.services import codex_app_tools_service as service
from backend.services import git_settings_service, worktree_settings_service
from backend.ws import events as _events  # Load declarative schemas before runtime-call tracing.


def request(body):
    raw = json.dumps(body).encode()
    async def receive():
        return {"type": "http.request", "body": raw, "more_body": False}
    return Request({"type": "http", "method": "POST", "path": "/api/internal/app-tools/call",
                    "headers": [(b"x-minicode-remote", b"0")]}, receive)


def git(root, *args):
    return subprocess.run(["git", "-c", "core.hooksPath=/dev/null", *args], cwd=root,
                          check=True, capture_output=True, text=True).stdout.strip()


async def main():
    with tempfile.TemporaryDirectory(prefix="handoff-", dir=Path(__file__).parent) as temp:
        root = Path(temp)
        checkout = root / "checkout"
        checkout.mkdir()
        git(checkout, "init", "-b", "main")
        git(checkout, "-c", "user.name=Audit Fixture", "-c", "user.email=audit@example.invalid",
            "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "fixture")
        repo = ConversationRepository(root / "conversations")
        source = repo.create_conversation(title="fixture caller", memory_mode="disabled")
        target = repo.create_conversation(title="fixture target", workspace_root=str(checkout), memory_mode="disabled")
        calls = set()
        def profile(frame, event, _arg):
            if event == "call" and frame.f_code.co_filename.startswith(str(ROOT / "backend") + "/"):
                calls.add((str(Path(frame.f_code.co_filename).relative_to(ROOT)), frame.f_code.co_name))
        observations = []
        with patch.object(routes, "_require_auth", lambda _request: None), \
             patch.object(service, "_get_repository", lambda _repository=None: repo), \
             patch.object(service, "_HANDOFF_STATUS", {}), \
             patch.object(git_settings_service, "GIT_PREFERENCES_FILE", root / "git-preferences.json"), \
             patch.object(worktree_settings_service, "managed_worktree_root", lambda: root / "worktrees"), \
             patch("backend.memory.settings.memory_settings_for_workspace",
                   lambda _root: SimpleNamespace(generate_memories=False)):
            for case in ("http_handoff", "mcp_handoff", "self_handoff"):
                calls.clear()
                tasks_before = set(asyncio.all_tasks())
                args = {"threadId": target.id, "followUpPrompt": "fixture follow-up"}
                meta = {"openai/threadId": target.id if case == "self_handoff" else source.id}
                sys.setprofile(profile)
                try:
                    if case == "mcp_handoff":
                        raw = await routes.streamable_http_codex_app_mcp(request({"jsonrpc": "2.0", "id": 1,
                            "method": "tools/call", "params": {"name": "handoff_thread", "arguments": args, "_meta": meta}}))
                        assert not raw["result"]["isError"]
                        result = raw["result"]["structuredContent"]
                    else:
                        raw = await routes.invoke_codex_app_tool_api(request({"name": "handoff_thread", "arguments": args, "_meta": meta}))
                        assert raw["ok"]
                        result = raw["result"]
                finally:
                    sys.setprofile(None)
                assert result["status"] == "ready", result
                assert result["preflight"]["allowed"]
                await asyncio.sleep(0)
                status = await service.execute_codex_app_tool("get_handoff_status", {"handoffId": result["handoffId"]}, repository=repo)
                canonical = await service.execute_codex_app_tool("get_handoff_status", {"operationId": result["handoffId"]}, repository=repo)
                record = repo.get_conversation(target.id)
                runtime_calls = sorted(f"{p}:{n}" for p, n in calls if p.startswith(("backend/ws/", "backend/app_server/", "backend/agent/loop")))
                assert not runtime_calls and set(asyncio.all_tasks()) == tasks_before, (runtime_calls, set(asyncio.all_tasks()) - tasks_before)
                assert record.workspace_root == str(checkout) and not record.git_isolated
                assert not Path(result["preflight"]["destination"]["path"]).exists()
                assert status["status"] == "ready" and canonical["status"] == "none"
                observations.append({"case": case, "status": status["status"], "allowed": True,
                    "preflight_called": ("backend/services/conversation_worktree_handoff_service.py", "build_handoff_preflight") in calls,
                    "runtime_calls": runtime_calls, "new_async_tasks": 0, "destination_created": False,
                    "binding_changed": False, "transcript_messages": len(record.transcript),
                    "worktree_count": git(checkout, "worktree", "list", "--porcelain").count("worktree "),
                    "canonical_operation_id_lookup": canonical["status"]})
            blocked = await service.execute_codex_app_tool("handoff_thread", {"threadId": source.id}, repository=repo)
            assert blocked["status"] == "blocked"
            observations.append({"case": "missing_workspace_negative_control", "status": blocked["status"],
                                 "check_codes": [c["code"] for c in blocked["preflight"]["checks"]]})
        paths = ["backend/services/codex_app_tools_service.py", "backend/services/conversation_worktree_handoff_service.py",
                 "backend/api/routes_app_tools.py", "backend/plugins/bundled/codex-app-tools/server.mjs"]
        output = {"scope": __doc__, "cases": observations,
                  "hashes": {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() for p in paths}}
        Path(__file__).with_suffix(".json").write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps(output, ensure_ascii=False, indent=2))


asyncio.run(main())
