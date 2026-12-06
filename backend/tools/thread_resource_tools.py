"""Current thread resource membership, using its captured repository owner."""
from __future__ import annotations

import json

from backend.async_cleanup import to_thread_cancel_safe
from backend.conversations.thread_resources import (
    pull_request_identity,
    pull_request_resource,
    worktree_identity,
    worktree_identity_keys,
)
from backend.services.thread_metadata_service import publish_thread_metadata
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema

_LIST_NAMES = frozenset({"list_artifacts", "list_attachments"})
_ADD_NAMES = frozenset({"attach_artifact", "create_attachment"})
_REMOVE_NAMES = frozenset({"remove_artifact", "remove_attachment"})
_DESCRIPTIONS = {
    "list_artifacts": "List this chat's current durable pull-request and worktree references, including archived worktree snapshots. Subagents can also list attachments from their parent chats. These are separate from uploaded files and chat history.",
    "list_attachments": "List this chat's current durable pull-request and worktree references, including archived worktree snapshots. Subagents can also list attachments from their parent chats. These are separate from uploaded files and chat history.",
    "attach_artifact": "Attach a pull request or worktree reference to the current chat. Use attachment_type/artifact_type='pull_request' with url, or 'worktree' with path.",
    "create_attachment": "Attach a pull request or worktree reference to the current chat. Use attachment_type='pull_request' with url, or attachment_type='worktree' with path.",
    "remove_artifact": "Unlink a pull request or worktree reference from the current chat. This removes only its saved reference; it does not close or delete the resource.",
    "remove_attachment": "Unlink a pull request or worktree reference from the current chat. This removes only its saved reference; it does not close or delete the resource.",
}


class ThreadResourceTool(BaseTool):
    permission = PermissionLevel.AUTO

    def __init__(self, name: str):
        if name not in _DESCRIPTIONS:
            raise ValueError(f"Unsupported thread resource tool: {name}")
        self.name = name
        self.read_only = name in _LIST_NAMES
        self.description = _DESCRIPTIONS[name]

    def get_spec(self):
        from backend.tools.contracts import ToolSpec
        return ToolSpec(name=self.name, capability="artifact.reference", toolset="artifact", exposure="core")

    def get_schema(self):
        if self.read_only:
            return ToolSchema(
                name=self.name,
                description=self.description,
                parameters={"type": "object", "properties": {}, "required": []},
            )
        uses_attachment_field = self.name in {"create_attachment", "remove_attachment"}
        type_field = "attachment_type" if uses_attachment_field else "artifact_type"
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    type_field: {"type": "string", "enum": ["pull_request", "worktree"]},
                    "url": {"type": "string", "description": "Pull request URL when type is pull_request."},
                    "path": {"type": "string", "description": "Worktree path when type is worktree."},
                },
                "required": [type_field],
            },
        )

    async def execute(self, args, context=None):
        if context is None or context.run_context is None or context.run_context.conversation_repository is None or not context.conversation_id:
            return ToolResult(content="The original chat repository and conversation owner are required", is_error=True)
        if not isinstance(args, dict):
            return ToolResult(content="Arguments must be a JSON object", is_error=True)
        repository = context.run_context.conversation_repository
        try:
            if self.read_only:
                result = await to_thread_cancel_safe(repository.thread_resources.list, context.conversation_id)
                # Codex Desktop parity (n2eO): subagents may also list attachments from their parent chat.
                ctx_meta = getattr(context, "metadata", None)
                parent_conv_id = str(
                    (ctx_meta.get("parent_conversation_id") if isinstance(ctx_meta, dict) else "")
                    or getattr(context.run_context, "parent_conversation_id", "")
                    or ""
                ).strip()
                if parent_conv_id and parent_conv_id != context.conversation_id:
                    try:
                        parent_result = await to_thread_cancel_safe(repository.thread_resources.list, parent_conv_id)
                        list_key = (
                            "data"
                            if isinstance(result, dict) and "data" in result
                            else ("attachments" if isinstance(result, dict) and "attachments" in result else "items")
                        )
                        own_items = list(result.get(list_key) or []) if isinstance(result, dict) else []
                        parent_key = (
                            "data"
                            if isinstance(parent_result, dict) and "data" in parent_result
                            else ("attachments" if isinstance(parent_result, dict) and "attachments" in parent_result else "items")
                        )
                        parent_items = list(parent_result.get(parent_key) or []) if isinstance(parent_result, dict) else []
                        if parent_items and isinstance(result, dict):
                            seen = {(it.get("attachment_type"), it.get("identity_key")) for it in own_items if isinstance(it, dict)}
                            merged = list(own_items)
                            for item in parent_items:
                                if isinstance(item, dict) and (item.get("attachment_type"), item.get("identity_key")) not in seen:
                                    merged.append({**item, "parent_conversation_id": parent_conv_id})
                                    seen.add((item.get("attachment_type"), item.get("identity_key")))
                            result = {**result, list_key: merged}
                    except ValueError:
                        pass
                return ToolResult(content=json.dumps(result, ensure_ascii=False))

            raw_type = args.get("attachment_type") if "attachment_type" in args else args.get("artifact_type")
            attachment_type = str(raw_type or "").strip()
            if attachment_type not in {"pull_request", "worktree"}:
                return ToolResult(
                    content="attachment_type (or artifact_type) must be 'pull_request' or 'worktree'",
                    is_error=True,
                )

            if attachment_type == "pull_request":
                raw_url = args.get("url")
                if not isinstance(raw_url, str) or not raw_url.strip():
                    return ToolResult(content="url is required for pull_request attachments", is_error=True)
                if self.name in _ADD_NAMES:
                    identity, payload = pull_request_resource(raw_url.strip())
                    result = await to_thread_cancel_safe(
                        repository.thread_resources.add,
                        context.conversation_id,
                        "pull_request",
                        identity,
                        payload,
                    )
                else:
                    identity = pull_request_identity(raw_url.strip())
                    removed = await to_thread_cancel_safe(
                        repository.thread_resources.remove,
                        context.conversation_id,
                        "pull_request",
                        identity,
                    )
                    result = {"removed": removed is not None}
            else:
                raw_path = args.get("path")
                if not isinstance(raw_path, str) or not raw_path.strip():
                    return ToolResult(content="path is required for worktree attachments", is_error=True)
                if self.name in _ADD_NAMES:
                    canonical, identity = worktree_identity_keys(raw_path.strip())
                    payload = {
                        "root": canonical,
                        "workspaceRoot": str(getattr(context, "workspace_root", "") or ""),
                        "backend": "git",
                    }
                    result = await to_thread_cancel_safe(
                        repository.thread_resources.add,
                        context.conversation_id,
                        "worktree",
                        identity,
                        payload,
                    )
                else:
                    identity = worktree_identity(raw_path.strip())
                    removed = await to_thread_cancel_safe(
                        repository.thread_resources.remove,
                        context.conversation_id,
                        "worktree",
                        identity,
                    )
                    result = {"removed": removed is not None}

            await publish_thread_metadata(repository)
            return ToolResult(content=json.dumps(result, ensure_ascii=False))
        except ValueError as error:
            return ToolResult(content=str(error), is_error=True)
