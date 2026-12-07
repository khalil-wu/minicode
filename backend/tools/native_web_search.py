"""Codex web.run extension, backed by the issuing provider's alpha/search route."""
from __future__ import annotations

from copy import deepcopy
import json
import math
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from backend.llm.model_request_policy import resolve_web_search_config, resolve_web_search_mode, source_model_request_capabilities
from backend.mcp.result_projection import _truncate_text
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema, default_namespace_description


_SCHEMA = json.loads(Path(__file__).with_name("source-web-run-schema.json").read_text())
_DESCRIPTION = Path(__file__).with_name("source-web_run_description.md").read_text()


def source_web_search_action(commands):
    """ext/web-search/tool.rs command_action, in the v2 camelCase representation."""
    for key in ("search_query", "literature_search_query", "image_query"):
        queries = commands.get(key)
        if isinstance(queries, list) and queries:
            return {"type": "search", "query": queries[0]["q"] if len(queries) == 1 else None,
                "queries": [query["q"] for query in queries] if len(queries) > 1 else None}

    def literal_url(ref):
        if not isinstance(ref, str):
            return None
        try:
            parsed = urlsplit(ref)
            if parsed.scheme and (parsed.scheme.lower() not in {"http", "https", "ftp", "ws", "wss"}
                    or parsed.netloc or parsed.path):
                return ref
        except ValueError:
            pass
        return None

    operations = commands.get("open")
    if isinstance(operations, list) and operations:
        url = literal_url(operations[0].get("ref_id"))
        if url is not None:
            return {"type": "openPage", "url": url}
    operations = commands.get("find")
    if isinstance(operations, list) and operations:
        return {"type": "findInPage", "url": literal_url(operations[0].get("ref_id")),
            "pattern": operations[0]["pattern"]}
    return {"type": "other"}


def source_web_search_details(commands, results=None):
    """Source core/web_search.rs web_search_action_detail and extension item fields."""
    action = source_web_search_action(commands)
    kind = action["type"]
    if kind == "search":
        queries = action["queries"] or []
        query = action["query"] or (queries[0] if queries else "")
        if not action["query"] and len(queries) > 1 and query:
            query += " ..."
    elif kind == "openPage":
        query = action["url"] or ""
    elif kind == "findInPage":
        pattern, url = action["pattern"], action["url"]
        query = f"'{pattern}' in {url}" if pattern is not None and url is not None else (
            f"'{pattern}'" if pattern is not None else url or "")
    else:
        query = ""
    return {"query": query, "action": action, "results": deepcopy(results)}


def standalone_web_search_enabled(config, definition=None) -> bool:
    """Source spec_plan and extension provider gates, before tool registration."""
    llm = config.llm
    from backend.llm.provider_contracts import hosted_web_search_supported
    provider_search = hosted_web_search_supported(wire_api=llm.wire_api, base_url=llm.base_url,
        declared=llm.supports_hosted_web_search) or llm.supports_standalone_web_search
    actor = any(name.lower() == "x-openai-actor-authorization" and str(value).strip()
        for name, value in llm.default_headers)
    extension_search = llm.provider == "openai" or actor or llm.supports_standalone_web_search
    lite = bool(definition is not None and definition.extra.get("use_responses_lite"))
    return (llm.wire_api == "responses" and provider_search and extension_search
        and (lite or config.feature_flags.enabled("standalone_web_search")))


def source_hosted_web_search_tool(snapshot, *, permission_mode="", standalone_available=None):
    """Source hosted_spec.rs: the tool belongs to the main Responses request."""
    config, definition = snapshot.config, snapshot.model_info
    if config.llm.wire_api != "responses" or definition is not None and definition.extra.get("use_responses_lite"):
        return None
    if standalone_available is None:
        standalone_available = standalone_web_search_enabled(config, definition)
    from backend.llm.provider_contracts import hosted_web_search_supported
    if standalone_available or not hosted_web_search_supported(wire_api=config.llm.wire_api,
            base_url=config.llm.base_url, declared=config.llm.supports_hosted_web_search):
        return None
    mode = resolve_web_search_mode(config, permission_mode=permission_mode)
    if mode == "disabled":
        return None
    tool = {"type": "web_search", "external_web_access": mode != "cached"}
    if mode == "indexed":
        tool["indexed_web_access"] = True
    options = resolve_web_search_config(config)
    if options is not None:
        if options.allowed_domains:
            tool["filters"] = {"allowed_domains": list(options.allowed_domains)}
        if options.user_location is not None:
            tool["user_location"] = options.user_location.to_user_location()
        if options.search_context_size is not None:
            tool["search_context_size"] = options.search_context_size
    # This is a model contract, not a configurable override of the output types.
    if definition is not None and definition.extra.get("web_search_tool_type") == "text_and_image":
        tool["search_content_types"] = ["text", "image"]
    return tool


def recent_search_input(messages):
    """Source history.rs and tools/response_history.rs: two real user turns, 1k assistant tokens."""
    visible = []
    for message in messages:
        role = message.role
        if role not in {"user", "assistant"} or message.private_model_only:
            continue
        if role == "user" and not message.is_user_input:
            continue
        if not message.content:
            continue
        item = {"type": "message", "role": role,
            "content": [{"type": "input_text" if role == "user" else "output_text", "text": message.content}]}
        if message.phase:
            item["phase"] = message.phase
        visible.append(item)
    users = [index for index, item in enumerate(visible) if item["role"] == "user"]
    if not users:
        return None
    visible = visible[users[-2] if len(users) > 1 else users[-1]:users[-1] + 1]
    remaining, output = 1000, []
    for item in visible:
        if item["role"] == "assistant":
            if remaining == 0:
                continue
            text = item["content"][0]["text"]
            tokens = math.ceil(len(text.encode()) / 4)
            if tokens > remaining:
                item["content"][0]["text"] = _truncate_text(text, "tokens", remaining)
                remaining = 0
            else:
                remaining -= tokens
        output.append(item)
    return output


class NativeWebSearchTool(BaseTool):
    name = "web__run"
    description = _DESCRIPTION
    permission = PermissionLevel.AUTO
    read_only = True
    open_world = True
    supports_parallel_tool_calls = True
    result_kind = "search"
    activity_kind = "webSearch"
    display_label = "Search web"

    def __init__(self, llm_provider=None):
        self._llm_provider = llm_provider

    def _schema(self, literature: bool):
        schema = deepcopy(_SCHEMA)
        if not literature:
            schema["properties"].pop("literature_search_query", None)
        return ToolSchema(name=self.name, description=self.description, parameters=schema,
            namespace="web", namespace_tool_name="run", namespace_description=default_namespace_description("web"))

    def get_schema(self):
        return self._schema(True)

    def model_schema(self):
        return self._schema(False)

    def model_schema_for_policy(self, policy):
        return self._schema(policy.native_web_literature_enabled)

    async def execute(self, args, context=None):
        snapshot = context.model_execution if context is not None else None
        if snapshot is None or not standalone_web_search_enabled(snapshot.config, snapshot.model_info):
            return ToolResult(content="Standalone web search is unavailable in this session.", is_error=True)
        mode = resolve_web_search_mode(snapshot.config, permission_mode=context.permission.mode)
        if mode == "disabled":
            return ToolResult(content="Web search is disabled by the active configuration.", is_error=True)
        supported = source_model_request_capabilities(snapshot.model, snapshot.model_info).get("experimental_supported_tools", [])
        if args.get("literature_search_query") is not None and "literature_search_query" not in supported:
            return ToolResult(content="literature_search_query is unavailable for this model", is_error=True)
        settings = {"allowed_callers": ["direct"], "external_web_access": "indexed" if mode == "indexed" else mode == "live"}
        options = resolve_web_search_config(snapshot.config)
        if options is not None:
            if options.allowed_domains:
                settings["filters"] = {"allowed_domains": list(options.allowed_domains)}
            if options.user_location is not None:
                settings["user_location"] = options.user_location.to_user_location()
            if options.search_context_size is not None:
                settings["search_context_size"] = options.search_context_size
        policy = snapshot.model_info.truncation_policy if snapshot.model_info is not None else snapshot.config.llm.truncation_policy
        budget = int((policy or {}).get("limit", 10000))
        if (policy or {}).get("mode") == "bytes":
            budget //= 4
        owner = context.run_context
        builder = owner.context_builder if owner is not None else None
        request = {"id": str(getattr(owner, "responses_session_id", "") or context.conversation_id),
            "model": snapshot.model, "commands": deepcopy(args), "settings": settings, "max_output_tokens": budget}
        if builder is not None:
            history = recent_search_input(builder._history)
            if history is not None:
                request["input"] = history
        try:
            response = await snapshot.llm.standalone_web_search(request, metadata=context.metadata)
            text = response["output"]
            if not isinstance(text, str):
                raise ValueError("standalone web search returned an invalid output")
            return ToolResult(content=text, native_tool_output=[{"type": "input_text", "text": text}],
                result_kind="search", provider=snapshot.provider, external_context=True,
                runtime_metadata={"code_mode_result": text,
                    "native_web_search": source_web_search_details(args, response.get("results"))})
        except Exception as error:
            text = str(error)
            encoded = text.encode()
            if len(encoded) > 1024:
                suffix = "… [truncated]"
                text = encoded[:1024-len(suffix.encode())].decode("utf-8", "ignore") + suffix
            return ToolResult(content=text, native_tool_output=text, is_error=True, result_kind="search",
                runtime_metadata={"native_web_search": source_web_search_details(args)})
