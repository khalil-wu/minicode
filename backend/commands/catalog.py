from __future__ import annotations

from copy import deepcopy
import re
from pathlib import Path
from typing import Any

import yaml

from backend.agent.instruction_discovery import _get_managed_minicode_dir
from backend.agent.markdown_scopes import (
    file_identity,
    get_markdown_directories,
)
from backend.workspace.state import get_explicit_active_workspace_root

def _availability(
    *,
    kind: str = "always",
    scope: str = "session",
    reason: str | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "kind": kind,
        "scope": scope,
    }
    if reason:
        payload["reason"] = reason
    return payload


from backend.services.code_review_service import review_template_prompt

_REVIEW_PROMPT = review_template_prompt()

_INIT_PROMPT = """Generate a file named .minicode/INSTRUCTIONS.md that serves as a contributor guide for this repository.
Before writing, check whether .minicode/INSTRUCTIONS.md already exists. If it does, do not overwrite or modify it.
If the repository has an existing AGENTS.md, CLAUDE.md, or similar agent instruction file, read it first and carry the still-accurate parts across; leave the original file in place.
Create a concise repository-specific guide with actionable sections for project structure, build/test/development commands, coding conventions, testing, and commit or pull-request guidance. Omit sections that do not apply and do not invent project facts."""


_BUILTIN_COMMAND_CATALOG: tuple[dict[str, Any], ...] = (
    {
        "name": "conversation.create",
        "label": "conversation.create",
        "description": "Create a new conversation runtime.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "conversation.switch",
        "label": "conversation.switch",
        "description": "Switch the active conversation for the current session.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "conversation.list",
        "label": "conversation.list",
        "description": "List conversations and active conversation state.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "conversation.delete",
        "label": "conversation.delete",
        "description": "Delete a conversation and remove its transcript storage.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "conversation.archive",
        "label": "conversation.archive",
        "description": "Archive the active conversation.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "conversation.unarchive",
        "label": "conversation.unarchive",
        "description": "Restore an archived conversation.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "conversation.rename",
        "label": "conversation.rename",
        "description": "Rename a conversation.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "conversation.memory_mode.set",
        "label": "conversation.memory_mode.set",
        "description": "Enable or disable long-term memory generation for a conversation.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "memory.reset",
        "label": "memory.reset",
        "description": "Clear generated memories while preserving task transcripts and memory modes.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "conversation.permission_mode.set",
        "label": "conversation.permission_mode.set",
        "description": "Update the active conversation permission mode.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "conversation.goal.set",
        "label": "conversation.goal.set",
        "description": "Set, inspect, pause, resume, or clear the active conversation goal.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "conversation.agent_mode.set",
        "label": "conversation.agent_mode.set",
        "description": "Update this conversation's interaction mode independently of permissions.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "conversation.permission.rules.list",
        "label": "conversation.permission.rules.list",
        "description": "List permission rules for the active conversation.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "conversation.permission.rules.add",
        "label": "conversation.permission.rules.add",
        "description": "Add a permission rule to the active conversation.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "conversation.permission.rules.remove",
        "label": "conversation.permission.rules.remove",
        "description": "Remove a permission rule from the active conversation.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "session.tasks.inspect",
        "label": "session.tasks.inspect",
        "description": "Inspect the current session task runtime summary.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "session.status.inspect",
        "label": "session.status.inspect",
        "description": "Inspect current runtime, model, MCP, and skill status.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "session.usage.inspect",
        "label": "session.usage.inspect",
        "description": "Inspect current context plus process-runtime token and cost totals.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "session.permissions.inspect",
        "label": "session.permissions.inspect",
        "description": "Inspect current permission mode and session rules.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "runtime.capabilities.inspect",
        "label": "runtime.capabilities.inspect",
        "description": "Inspect current runtime tool, command, skill, MCP, and permission capability exposure.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "read_artifact",
        "label": "read_artifact",
        "description": "Read a stored artifact body by artifact id.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "interrupt",
        "label": "interrupt",
        "description": "Interrupt the active turn for the current session.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
    {
        "name": "llm.model.set",
        "label": "llm.model.set",
        "description": "Change the selected model for the current session.",
        "type": "protocol",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="websocket"),
    },
)


_COMPOSER_COMMAND_CATALOG: tuple[dict[str, Any], ...] = (
    {
        "id": "cmd-review",
        "name": "review",
        "command": "review",
        "label": "/review",
        "description": "审查未提交的更改，或与某个分支进行比较",
        "template": _REVIEW_PROMPT,
        "search_text": "review audit code quality bug risk",
        "type": "template",
        "kind": "template",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(),
    },
    {
        "id": "cmd-export",
        "name": "export",
        "command": "export",
        "label": "/export",
        "description": "导出当前 MiniCode 会话树。",
        "template": "/export",
        "search_text": "export minicode conversation session tree",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-plan",
        "name": "plan",
        "command": "plan",
        "label": "/plan",
        "description": "进入只读 Plan 模式，先探索并提交实施方案",
        "template": "/plan",
        "search_text": "local legacy plan readonly permissions",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-permissions-local",
        "name": "permissions",
        "command": "permissions",
        "label": "/permissions",
        "description": "查看或切换权限模式，并管理规则",
        "template": "/permissions",
        "search_text": "local permissions mode rules list add remove deny override confirm auto plan bypass",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
        "args": [
            {"value": "confirm", "description": "Ask — 写操作需确认"},
            {"value": "diff", "description": "Diff review — 改动需审查"},
            {"value": "auto", "description": "Auto — 自动执行常规操作"},
            {"value": "rules list", "description": "查看权限规则"},
        ],
    },
    {
        "id": "cmd-bypass",
        "name": "bypass",
        "command": "bypass",
        "label": "/bypass",
        "description": "Switch to bypass permission mode for an explicitly trusted session.",
        "template": "/bypass",
        "search_text": "local bypass permissions dangerous advanced",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": False,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-effort",
        "name": "effort",
        "command": "effort",
        "label": "/effort",
        "description": "Set a reasoning effort advertised by the active model.",
        "template": "/effort high",
        "search_text": "local effort reasoning none minimal low medium high xhigh max ultra",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
        "args": [
            {"value": "none", "description": "关闭 reasoning（供应商支持时）"},
            {"value": "minimal", "description": "最少推理"},
            {"value": "low", "description": "最快，适合简单任务"},
            {"value": "medium", "description": "平衡速度与质量"},
            {"value": "high", "description": "更深入的推理"},
            {"value": "xhigh", "description": "OpenAI 官方最高推理档"},
            {"value": "max", "description": "最强推理，最慢"},
            {"value": "ultra", "description": "模型声明支持时使用 Ultra"},
        ],
    },
    {
        "id": "cmd-skill-local",
        "name": "skill",
        "command": "skill",
        "label": "/skill",
        "description": "选择一个技能用于下一条消息",
        "template": "/skill",
        "search_text": "local skill select invoke",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-skills-local",
        "name": "skills",
        "command": "skills",
        "label": "/skills",
        "description": "管理和安装技能",
        "template": "/skills",
        "search_text": "local skills browse select install",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-model-local",
        "name": "model",
        "command": "model",
        "label": "/model",
        "description": "选择或配置当前模型",
        "template": "/model",
        "search_text": "local model provider reasoning",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-mcp-local",
        "name": "mcp",
        "command": "mcp",
        "label": "/mcp",
        "description": "管理 MCP 连接器和工具",
        "template": "/mcp",
        "search_text": "local mcp connectors tools",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-plugins-local",
        "name": "plugins",
        "command": "plugins",
        "label": "/plugins",
        "description": "管理本地 MiniCode 插件",
        "template": "/plugins",
        "search_text": "local plugins bundles skills mcp apps hooks",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-agent-editor-local",
        "name": "agent-editor",
        "command": "agent-editor",
        "label": "/agent-editor",
        "description": "打开智能体编辑器，管理自定义子智能体角色",
        "template": "/agent-editor",
        "search_text": "local agent editor custom agents subagent roles 智能体 编辑器 自定义 角色",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-new-local",
        "name": "new",
        "command": "new",
        "label": "/new",
        "description": "新建空白会话",
        "template": "/new",
        "search_text": "local new conversation",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-clear-local",
        "name": "clear",
        "command": "clear",
        "label": "/clear",
        "description": "清空当前会话历史",
        "template": "/clear",
        "search_text": "local clear composer attachments",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-approve-local",
        "name": "approve",
        "command": "approve",
        "label": "/approve",
        "description": "Approve a recent auto-review denial",
        "template": "/approve",
        "search_text": "local guardian approve denied auto-review retry",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="conversation"),
    },
    {
        "id": "cmd-compact-local",
        "name": "compact",
        "command": "compact",
        "label": "/compact",
        "description": "手动压缩对话上下文以释放 token 预算",
        "template": "/compact",
        "search_text": "local compact context summary tokens",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-goal-local",
        "name": "goal",
        "command": "goal",
        "label": "/goal",
        "description": "Set or manage a persistent conversation goal.",
        "template": "/goal",
        "search_text": "local goal objective target pause resume clear",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
        "args": [
            {"value": "set", "description": "设定目标（后跟目标描述）"},
            {"value": "pause", "description": "暂停当前目标"},
            {"value": "resume", "description": "恢复目标"},
            {"value": "clear", "description": "清除目标"},
        ],
    },
    {
        "id": "cmd-memory-local",
        "name": "memory",
        "command": "memory",
        "label": "/memory",
        "description": "切换会话记忆模式",
        "template": "/memory enabled",
        "search_text": "local memory mode enabled disabled",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
        "args": [
            {"value": "enabled", "description": "允许生成长期记忆"},
            {"value": "disabled", "description": "禁止生成长期记忆"},
        ],
    },
    {
        "id": "cmd-archive-local",
        "name": "archive",
        "command": "archive",
        "label": "/archive",
        "description": "归档当前会话",
        "template": "/archive",
        "search_text": "local archive conversation",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-unarchive-local",
        "name": "unarchive",
        "command": "unarchive",
        "label": "/unarchive",
        "description": "取消归档当前会话",
        "template": "/unarchive",
        "search_text": "local unarchive restore conversation",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-tasks-local",
        "name": "tasks",
        "command": "tasks",
        "label": "/tasks",
        "description": "查看当前会话任务状态",
        "template": "/tasks",
        "search_text": "local runtime tasks status running pending failed",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-status-local",
        "name": "status",
        "command": "status",
        "label": "/status",
        "description": "查看当前运行指标",
        "template": "/status",
        "search_text": "local runtime status metrics counters",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-usage-local",
        "name": "usage",
        "command": "usage",
        "label": "/usage",
        "description": "查看当前会话 token、上下文和成本用量",
        "template": "/usage",
        "search_text": "local usage cost token context budget",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-context-local",
        "name": "context",
        "command": "context",
        "label": "/context",
        "description": "查看上下文 token 用量和压缩阈值",
        "template": "/context",
        "search_text": "local context token budget compact",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-cost-local",
        "name": "cost",
        "command": "cost",
        "label": "/cost",
        "description": "查看当前上下文及本次应用运行期的成本和模型用量",
        "template": "/cost",
        "search_text": "local cost usage spend price",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-init-template",
        "name": "init",
        "command": "init",
        "label": "/init",
        "description": "分析代码库并生成 .minicode/INSTRUCTIONS.md 项目说明",
        "template": _INIT_PROMPT,
        "search_text": "template init instructions agentsmd documentation bootstrap",
        "type": "template",
        "kind": "template",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-help-local",
        "name": "help",
        "command": "help",
        "label": "/help",
        "description": "查看本地命令帮助",
        "template": "/help",
        "search_text": "local help commands",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-resume-local",
        "name": "resume",
        "command": "resume",
        "label": "/resume",
        "description": "从上次中断的任务恢复继续（断点续跑）",
        "template": "/resume",
        "search_text": "local resume checkpoint recover continue retry",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-fast-local",
        "name": "fast",
        "command": "fast",
        "label": "/fast",
        "description": "切换或设置模型速度档位（fast / flex / priority / default）",
        "template": "/fast",
        "search_text": "local fast speed service_tier flex priority default",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
        "args": [
            {"value": "on", "description": "开启 Fast 速度档位"},
            {"value": "off", "description": "恢复默认速度档位"},
            {"value": "flex", "description": "切换为 Flex 速度档位"},
            {"value": "priority", "description": "切换为 Priority 速度档位"},
            {"value": "default", "description": "恢复默认速度档位"},
        ],
    },
    {
        "id": "cmd-fork-local",
        "name": "fork",
        "command": "fork",
        "label": "/fork",
        "description": "从当前对话分叉出新对话（支持 local / worktree）",
        "template": "/fork",
        "search_text": "local fork branch conversation worktree local",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
        "args": [
            {"value": "local", "description": "在当前工作区创建分叉对话"},
            {"value": "worktree", "description": "分叉并移至隔离工作树"},
        ],
    },
    {
        "id": "cmd-side-local",
        "name": "side",
        "command": "side",
        "label": "/side",
        "description": "在侧边聊天中打开当前对话",
        "template": "/side",
        "search_text": "local side chat panel open split",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-pet-local",
        "name": "pet",
        "command": "pet",
        "label": "/pet",
        "description": "唤出或隐藏桌面宠物（支持 settings）",
        "template": "/pet",
        "search_text": "local pet desktop companion toggle settings",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="global"),
        "args": [
            {"value": "toggle", "description": "切换桌面宠物显示状态"},
            {"value": "settings", "description": "打开桌面宠物设置"},
        ],
    },
    {
        "id": "cmd-pin-local",
        "name": "pin",
        "command": "pin",
        "label": "/pin",
        "description": "置顶或取消置顶当前对话",
        "template": "/pin",
        "search_text": "local pin unpin thread conversation sidebar",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
        "args": [
            {"value": "on", "description": "置顶当前对话"},
            {"value": "off", "description": "取消置顶当前对话"},
        ],
    },
    {
        "id": "cmd-rename-local",
        "name": "rename",
        "command": "rename",
        "label": "/rename",
        "description": "重命名当前对话（留空打开重命名弹窗）",
        "template": "/rename ",
        "search_text": "local rename title conversation thread",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-delete-local",
        "name": "delete",
        "command": "delete",
        "label": "/delete",
        "description": "确认并删除当前对话",
        "template": "/delete",
        "search_text": "local delete remove conversation thread",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-personality-local",
        "name": "personality",
        "command": "personality",
        "label": "/personality",
        "description": "切换回复风格（friendly / pragmatic / none / default）",
        "template": "/personality ",
        "search_text": "local personality tone style friendly pragmatic none default",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
        "args": [
            {"value": "friendly", "description": "友好协作风格"},
            {"value": "pragmatic", "description": "务实简洁风格"},
            {"value": "none", "description": "关闭风格提示"},
            {"value": "default", "description": "恢复默认风格"},
        ],
    },
    {
        "id": "cmd-recap-local",
        "name": "recap",
        "command": "recap",
        "label": "/recap",
        "description": "总结当前对话进展与下一步待办（8k 有界上下文）",
        "template": "/recap",
        "search_text": "local recap summary catch up next action",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="conversation"),
    },
    {
        "id": "cmd-btw-local",
        "name": "btw",
        "command": "btw",
        "label": "/btw",
        "description": "发起临时侧边对话（不打断主线程任务）",
        "template": "/btw ",
        "search_text": "local btw side conversation quick question",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-stop-local",
        "name": "stop",
        "command": "stop",
        "label": "/stop",
        "description": "停止当前会话的所有后台终端",
        "template": "/stop",
        "search_text": "local stop clean background terminals processes",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="conversation"),
    },
    {
        "id": "cmd-clean-local",
        "name": "clean",
        "command": "clean",
        "label": "/clean",
        "description": "清理当前会话的所有后台终端（/stop 别名）",
        "template": "/clean",
        "search_text": "local clean stop background terminals processes",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="conversation"),
    },
    {
        "id": "cmd-ps-local",
        "name": "ps",
        "command": "ps",
        "label": "/ps",
        "description": "列出当前会话活跃的后台终端进程",
        "template": "/ps",
        "search_text": "local ps background terminals processes list",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="conversation"),
    },
    {
        "id": "cmd-diff-local",
        "name": "diff",
        "command": "diff",
        "label": "/diff",
        "description": "显示当前工作区 Git 变更（含未跟踪文件）",
        "template": "/diff",
        "search_text": "local diff git status changes untracked",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-hooks-local",
        "name": "hooks",
        "command": "hooks",
        "label": "/hooks",
        "description": "查看和管理生命周期 Hook",
        "template": "/hooks",
        "search_text": "local hooks lifecycle automation triggers",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-debug-config-local",
        "name": "debug-config",
        "command": "debug-config",
        "label": "/debug-config",
        "description": "查看配置层叠栈与托管约束来源（调试用）",
        "template": "/debug-config",
        "search_text": "local debug config layers requirements sources",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-worktree-local",
        "name": "worktree",
        "command": "worktree",
        "label": "/worktree",
        "description": "在新的隔离 Git Worktree 中启动或继续对话",
        "template": "/worktree",
        "search_text": "local worktree git branch isolated workspace",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-agents-local",
        "name": "agents",
        "command": "agents",
        "label": "/agents",
        "description": "打开智能体指挥中心，查看活跃子智能体",
        "template": "/agents",
        "search_text": "local agents subagents multi-agent command center",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
    {
        "id": "cmd-subagents-local",
        "name": "subagents",
        "command": "subagents",
        "label": "/subagents",
        "description": "在当前会话的子智能体之间切换或查看状态",
        "template": "/subagents",
        "search_text": "local subagents agents multi-agent switch",
        "type": "local",
        "kind": "local",
        "source": "builtin",
        "enabled": True,
        "availability": _availability(scope="session"),
    },
)


# Codex `codex-rs/tui/src/slash_command.rs:170-313` execution state-machine metadata.
_DISALLOWED_DURING_TASK_COMMANDS: frozenset[str] = frozenset({
    "new",
    "delete",
    "fork",
    "worktree",
    "init",
    "compact",
    "recap",
    "export",
    "keymap",
    "tui",
    "vim",
    "setup-default-sandbox",
    "experimental",
    "memories",
    "memory",
    "import",
    "review",
    "plan",
    "cd",
    "clear",
    "logout",
    "config",
    "theme",
    "pet",
    "pets",
    "bypass",
    "agent-editor",
})

_SIDE_CONVERSATION_ALLOWED_COMMANDS: frozenset[str] = frozenset({
    "copy",
    "agents",
    "subagents",
    "export",
    "raw",
    "diff",
    "mention",
    "status",
    "daemon",
    "warnings",
    "pwd",
    "cwd",
    "usage",
    "ide",
    "rename",
    "help",
    "cost",
    "context",
    "model",
    "ps",
    "btw",
    "recap",
    "exit",
    "close",
    "theme",
    "personality",
    "approve",
    "clear",
    "compact",
    "hooks",
    "debug-config",
})

_REQUIRES_DISPATCH_VALIDATION_COMMANDS: frozenset[str] = frozenset({
    "fork",
    "review",
})

_SUPPORTS_INLINE_ARGS_COMMANDS: frozenset[str] = frozenset({
    "review",
    "model",
    "permissions",
    "title",
    "statusline",
    "rename",
    "new",
    "clear",
    "fork",
    "plan",
    "goal",
    "voice",
    "ide",
    "keymap",
    "mcp",
    "export",
    "raw",
    "cd",
    "pwd",
    "usage",
    "pet",
    "pets",
    "side",
    "btw",
    "resume",
    "effort",
    "fast",
    "pin",
    "personality",
    "memory",
    "skill",
    "skills",
    "approve",
    "worktree",
    "diff",
})


def get_slash_command_policy(
    command_name: str,
    entry: dict[str, Any] | None = None,
) -> dict[str, bool]:
    """Return Codex slash-command state-machine flags for a command name or catalog entry."""
    cmd = str(command_name or "").strip().lstrip("/").lower()
    if entry is not None:
        if not cmd:
            cmd = str(entry.get("command") or entry.get("name") or "").strip().lstrip("/").lower()
        is_template = str(entry.get("type") or entry.get("kind") or "").strip().lower() == "template"
    else:
        is_template = False

    default_during_task = (not is_template) and (cmd not in _DISALLOWED_DURING_TASK_COMMANDS)
    default_in_side = cmd in _SIDE_CONVERSATION_ALLOWED_COMMANDS
    default_dispatch_validation = cmd in _REQUIRES_DISPATCH_VALIDATION_COMMANDS
    default_inline_args = is_template or (cmd in _SUPPORTS_INLINE_ARGS_COMMANDS)

    if isinstance(entry, dict):
        return {
            "available_during_task": bool(entry.get("available_during_task", default_during_task)),
            "available_in_side_conversation": bool(
                entry.get("available_in_side_conversation", default_in_side)
            ),
            "requires_dispatch_validation": bool(
                entry.get("requires_dispatch_validation", default_dispatch_validation)
            ),
            "supports_inline_args": bool(entry.get("supports_inline_args", default_inline_args)),
        }
    return {
        "available_during_task": default_during_task,
        "available_in_side_conversation": default_in_side,
        "requires_dispatch_validation": default_dispatch_validation,
        "supports_inline_args": default_inline_args,
    }


def _annotate_command_policy(entry: dict[str, Any]) -> dict[str, Any]:
    policy = get_slash_command_policy(str(entry.get("command") or entry.get("name") or ""), entry)
    entry.setdefault("available_during_task", policy["available_during_task"])
    entry.setdefault("available_in_side_conversation", policy["available_in_side_conversation"])
    entry.setdefault("requires_dispatch_validation", policy["requires_dispatch_validation"])
    entry.setdefault("supports_inline_args", policy["supports_inline_args"])
    return entry


def get_builtin_command_catalog() -> list[dict[str, Any]]:
    return [deepcopy(entry) for entry in _BUILTIN_COMMAND_CATALOG]


def get_builtin_command_names() -> list[str]:
    return [str(entry["name"]) for entry in _BUILTIN_COMMAND_CATALOG]


_COMMAND_FRONTMATTER_RE = re.compile(r"\A\ufeff?---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)", re.DOTALL)


def _file_command_sources(workspace_root: Path | None) -> list[tuple[Path, str, bool]]:
    command_dirs = [
        (scope.path, scope.source, False)
        for scope in get_markdown_directories(
            "commands",
            workspace_root,
            managed_root=_get_managed_minicode_dir(),
            session_project_root=get_explicit_active_workspace_root(),
        )
    ]
    skill_dirs = [
        (scope.path, scope.source, True)
        for scope in get_markdown_directories(
            "skills",
            workspace_root,
            managed_root=_get_managed_minicode_dir(),
            session_project_root=get_explicit_active_workspace_root(),
        )
    ]
    return [*command_dirs, *skill_dirs]


def _file_command_dirs(workspace_root: Path | None) -> list[tuple[Path, str]]:
    return [(path, source) for path, source, _is_skill_root in _file_command_sources(workspace_root)]
def _parse_file_command(path: Path, source: str) -> dict[str, Any] | None:
    try:
        raw = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None
    frontmatter: dict[str, Any] = {}
    match = _COMMAND_FRONTMATTER_RE.match(raw)
    if match is None and re.match(r"\A\ufeff?---[ \t]*(?:\r?\n|\Z)", raw):
        return None
    if match:
        try:
            parsed = yaml.safe_load(match.group(1))
        except yaml.YAMLError:
            return None
        if parsed is not None and not isinstance(parsed, dict):
            return None
        frontmatter = parsed or {}
        raw = raw[match.end():]
    template = raw.strip()
    if not template:
        return None
    name = path.stem.strip().lower()
    description = str(frontmatter.get("description") or "").strip()
    if not description:
        description = next(
            (line.lstrip("# ").strip() for line in template.splitlines() if line.strip()),
            f"Run project command {name}",
        )[:160]
    argument_hint = str(
        frontmatter.get("argument-hint") or frontmatter.get("argument_hint") or ""
    ).strip()
    raw_argument_names = frontmatter.get("arguments")
    if isinstance(raw_argument_names, str):
        argument_names = [
            item for item in raw_argument_names.split()
            if item and not item.isdecimal()
        ]
    elif isinstance(raw_argument_names, list):
        argument_names = [
            str(item).strip() for item in raw_argument_names
            if str(item).strip() and not str(item).strip().isdecimal()
        ]
    else:
        argument_names = []
    user_invocable = frontmatter.get("user-invocable", True)
    if isinstance(user_invocable, str):
        user_invocable = user_invocable.strip().lower() not in {"false", "no", "0"}
    if not bool(user_invocable):
        return None
    return {
        "id": f"file-command:{source}:{path}",
        "name": name,
        "command": name,
        "label": f"/{name}",
        "description": description,
        "template": template,
        "search_text": f"{name} {description} {source}",
        "type": "template",
        "kind": "template",
        "source": source,
        "source_path": str(path),
        "argument_hint": argument_hint,
        "argument_names": argument_names,
        "base_dir": str(path.parent),
        "is_skill_file": path.name.casefold() == "skill.md",
        "enabled": True,
        "availability": _availability(),
    }


def get_file_command_catalog(
    workspace_root: str | Path | None = None,
    *,
    resolve_active_workspace: bool = True,
) -> list[dict[str, Any]]:
    root = (
        Path(workspace_root).expanduser().absolute()
        if workspace_root is not None
        else (
            get_explicit_active_workspace_root()
            if resolve_active_workspace
            else None
        )
    )
    commands: dict[str, dict[str, Any]] = {}
    seen_files: set[tuple[int, int]] = set()
    for directory, source, is_skill_root in _file_command_sources(root):
        if not directory.is_dir():
            continue
        # CC's markdownConfigLoader recursively discovers commands and derives
        # colon-separated namespaces from subdirectories (for example
        # commands/review/security.md -> /review:security).
        all_paths = sorted(directory.rglob("*.md"), key=lambda item: str(item).casefold())
        # Match CC's transformSkillFiles: a directory containing SKILL.md is
        # represented by that file alone; sibling and descendant markdown files
        # (e.g. skills/<slug>/references/*.md) are never exposed as separate commands.
        # Within skills/ roots, only SKILL.md files are eligible slash commands.
        skill_dirs = {
            path.parent
            for path in all_paths
            if path.name.casefold() == "skill.md"
        }

        def _is_exposed_command_path(path: Path) -> bool:
            is_skill_file = path.name.casefold() == "skill.md"
            if is_skill_root and not is_skill_file:
                return False
            if is_skill_file:
                # Ignore nested SKILL.md located strictly underneath an ancestor skill dir.
                return not any(parent in skill_dirs for parent in path.parents if parent != path.parent)
            # Exclude both siblings (path.parent in skill_dirs) and any descendant files
            # under a skill directory (e.g. <skill>/references/rollback.md).
            return not any(parent in skill_dirs for parent in path.parents)

        paths = [path for path in all_paths if _is_exposed_command_path(path)]
        for path in paths:
            identity = file_identity(path)
            if identity is not None and identity in seen_files:
                continue
            if identity is not None:
                seen_files.add(identity)
            entry = _parse_file_command(path, source)
            if entry is not None:
                relative = path.relative_to(directory).with_suffix("")
                if path.name.casefold() == "skill.md":
                    skill_relative = path.parent.relative_to(directory)
                    entry["name"] = ":".join(skill_relative.parts).strip().lower()
                else:
                    entry["name"] = ":".join(relative.parts).strip().lower()
                if not entry["name"]:
                    entry["name"] = path.parent.name.strip().lower()
                entry["command"] = entry["name"]
                entry["label"] = f"/{entry['name']}"
                entry["search_text"] = (
                    f"{entry['name']} {entry['description']} {source}"
                )
                commands.setdefault(str(entry["command"]), entry)
    return list(commands.values())


def get_composer_command_catalog(
    workspace_root: str | Path | None = None,
    *,
    resolve_active_workspace: bool = True,
) -> list[dict[str, Any]]:
    """Custom file commands first, builtins after (cc loadAllCommands order).

    cc resolves slash commands by first match over this order, so a project
    ``commands/review.md`` shadows the builtin ``/review`` instead of being
    silently dropped.
    """
    builtins = [deepcopy(entry) for entry in _COMPOSER_COMMAND_CATALOG]
    seen: set[str] = set()
    merged: list[dict[str, Any]] = []
    for entry in (
        *get_file_command_catalog(
            workspace_root,
            resolve_active_workspace=resolve_active_workspace,
        ),
        *builtins,
    ):
        name = str(entry.get("command") or "").casefold()
        if not name or name in seen:
            continue
        seen.add(name)
        merged.append(_annotate_command_policy(entry))
    return merged


def _command_entry_enabled(entry: dict[str, Any]) -> bool:
    if not bool(entry.get("enabled", True)):
        return False
    if entry.get("command") == "agent-editor" and entry.get("source") == "builtin":
        from backend.feature_flags import feature_enabled

        return feature_enabled("agent_editor")
    return True


def get_enabled_composer_command_catalog(
    workspace_root: str | Path | None = None,
    *,
    resolve_active_workspace: bool = True,
) -> list[dict[str, Any]]:
    return [
        entry
        for entry in get_composer_command_catalog(
            workspace_root,
            resolve_active_workspace=resolve_active_workspace,
        )
        if _command_entry_enabled(entry)
    ]
