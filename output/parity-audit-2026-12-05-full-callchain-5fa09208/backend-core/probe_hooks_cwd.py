"""Read-only helper-chain probe for reopened AUDIT261204-HOOKS-01 cwd subitem.

Run from the repository root with `.venv/bin/python <this file>`.
No shell command or hook subprocess is executed; these are production helpers.
"""
import json
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from backend.agent.tool_execution import _tool_hook_request
from backend.hooks.manager import HookManager, _hook_input
from backend.hooks.models import HookEvent

manager = object.__new__(HookManager)
manager.workspace_root = Path('/workspace')
rows = []
for tool_name, args in [
    ('exec_command', {'cmd': 'pwd', 'workdir': '/workspace/subdir'}),
    ('run_command', {'command': 'pwd', 'cwd': '/workspace/subdir'}),
]:
    hook_name, hook_args = _tool_hook_request(SimpleNamespace(name=tool_name, arguments=args))
    fields = manager._tool_env(hook_name, hook_args)
    for event in [HookEvent.PRE_TOOL_USE, HookEvent.PERMISSION_REQUEST, HookEvent.POST_TOOL_USE]:
        payload = _hook_input(event, fields, manager.workspace_root)
        assert payload['cwd'] == '/workspace'
        rows.append({
            'tool': tool_name,
            'event': event.value,
            'execution_args': args,
            'hook_tool_input': payload.get('tool_input'),
            'hook_cwd': payload['cwd'],
            'expected_local_tool_cwd': '/workspace/subdir',
        })
    direct = _hook_input(HookEvent.PRE_TOOL_USE, manager._tool_env(hook_name, args), manager.workspace_root)
    assert direct['cwd'] == '/workspace/subdir'
    rows.append({'control': 'direct_manager_with_unnormalized_args', 'tool': tool_name, 'hook_cwd': direct['cwd']})
print(json.dumps(rows, ensure_ascii=False, indent=2))
