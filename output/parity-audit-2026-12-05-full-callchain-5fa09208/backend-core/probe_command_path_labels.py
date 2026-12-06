"""Capture production command start events without executing any shell command."""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from backend.agent.tool_events import tool_call_start_event
from backend.llm.base import ToolCallEvent


def main() -> None:
    cases = [
        ("src", "rg --files webview/src", "webview", "src"),
        ("dist", "ls ./dist", ".", "dist"),
        ("modules", "rg TODO packages/app/node_modules/", "TODO · app", "TODO · node_modules"),
        ("build", "find app/build -type f", "app", "build"),
        ("ordinary", "ls packages/app", "app", "app"),
        ("sole_src", "rg --files src/", "src", "src"),
        ("read", "cat webview/src/main.ts", "main.ts", "main.ts"),
    ]
    records = []
    for name, command, reference_target, actual_target in cases:
        call = ToolCallEvent(id=f"path-{name}", name="exec_command", arguments={"cmd": command, "shell": "/bin/zsh", "login": False})
        event = tool_call_start_event(call, started_epoch=1, iteration_id="path-audit", workspace_root="/audit/project")
        records.append({"case": name, "command": command, "reference_target": reference_target, "actual_target": actual_target, "wire": {"type": event.type, **event.data}})
    result = {"boundary": "Production tool_call_start_event and command parser; no shell, provider, Agent, transport, or actual user data was executed.", "cases": records}
    out = Path(__file__).with_suffix(".json")
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"cases": len(records), "output": str(out)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
