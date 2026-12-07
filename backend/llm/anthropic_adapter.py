"""
Anthropic Claude 适配器（DESIGN.md §一 LLM Adapter）。

增强特性：
  - 消息交替规则保证（user/assistant 严格交替）
  - message_delta 最终 usage（含 cache tokens）
  - stop_reason 处理（end_turn / tool_use / max_tokens）
  - system prompt byte-stable prefix split
  - extended thinking 支持（Claude 4+）
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from collections.abc import Mapping
from typing import Any, AsyncIterator

import httpx

from backend.agent.prompting import CONDITIONAL_RULES_BOUNDARY, split_sys_prompt_prefix
from backend.agent.lifecycle_errors import LifecycleStaleError as ExtensionStaleError
from backend.llm.base import (
    emit_provider_lifecycle_request,
    LLMAdapter,
    LLMSideCallContext,
    LLMMessage,
    StreamEvent,
    StreamEventType,
    ToolCallDeltaEvent,
    ToolCallEvent,
    ToolCallStartEvent,
    UsageInfo,
    emit_provider_lifecycle_headers,
    emit_provider_lifecycle_response,
    estimate_tool_schema_tokens,
    sanitize_llm_request_metadata,
)
from backend.llm.provider_contracts import ReasoningPolicy
from backend.llm.capabilities import (
    ProviderCapabilities,
    capabilities_from_anthropic_adapter,
)
from backend.llm.errors import (
    sanitize_llm_error_message,
)
from backend.llm.openai_usage import _get_usage_cost_usd, _get_usage_field
from backend.llm.proxy_policy import (
    normalize_provider_proxy_mode,
)
from backend.llm.sse import SSEMalformedBudget, iter_sse_data
from backend.tools.catalog import canonicalize_tool_schemas

from backend.llm.anthropic_protocol import (
    anthropic_tool_input_schema,
    _adaptive_thinking_effort,
    _anthropic_container_metadata,
    _anthropic_content_delta_protocol_code,
    _anthropic_declared_error_event,
    _anthropic_exception_error_event,
    _anthropic_provider_activity,
    _anthropic_provider_message_item,
    _anthropic_public_citations,
    _anthropic_refusal_metadata,
    _anthropic_replay_content,
    _anthropic_request_metadata,
    _anthropic_safe_request_summary_from_payload,
    _anthropic_stream_protocol_error,
    _anthropic_tool_protocol_error,
    _anthropic_usage_metadata,
    _anthropic_usage_value_or_existing,
    _anthropic_web_search_sources,
    _cache_control,
    _cache_ttl_1h_enabled,
    _detached_anthropic_content_block,
    _detached_anthropic_tool_input,
    _detached_anthropic_value,
    _is_adaptive_thinking_model,
    _ANTHROPIC_STREAM_CONTENT_TYPES,
    _CacheEditingState,
    _json_fingerprint,
    _strip_excess_anthropic_media,
)

logger = logging.getLogger(__name__)

_DELTA_DEBOUNCE_BYTES = 128

# Anthropic 1h prompt-cache TTL requires this beta header.
# https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching#1-hour-cache-duration
_EXTENDED_CACHE_TTL_BETA_HEADER = "extended-cache-ttl-2025-04-11"


class AnthropicAdapter(LLMAdapter):
    """
    Anthropic Claude 适配器。

    使用示例：
        adapter = AnthropicAdapter(api_key="sk-ant-...", model="claude-sonnet-4-6")
        async for event in adapter.stream_chat(messages, tools):
            ...
    """

    # Session-scoped cache of converted tool schemas. Tool schemas sit at
    # API position 2 (after system prompt), so any byte-level change busts
    # the entire tool block AND everything downstream. Memoizing per-adapter
    # (session) locks the schema bytes at first render — mid-session tool
    # description drift no longer churns the serialized array. The cache key
    # includes the input schema fingerprint, matching current Claude Code: a
    # reconnected MCP tool with the same name but a new contract must not reuse
    # a stale first-render schema.
    _tool_schema_cache: dict[str, dict[str, Any]]

    def __init__(
        self,
        api_key: str,
        model: str = "",
        small_fast_model: str = "",
        base_url: str | None = None,
        max_tokens: int | float = 8_000,
        context_window: int | float = 0,
        thinking_budget: int | None = None,
        use_auth_token: bool = False,
        cache_editing_beta_header: str = "",
        default_headers: Mapping[str, str] | None = None,
        provider_id: str = "anthropic",
        proxy_mode: str = "inherit",
        model_instructions: str = "",
        reasoning_effort: str = "",
        reasoning_effort_levels: tuple[str, ...] = (),
        context_window_source: str = "provider",
        context_window_verified: bool = True,
        max_context_window: int | float = 0,
        max_context_window_source: str = "",
        max_context_window_verified: bool = False,
        tool_mode: str = "",
        supports_hosted_web_search: bool | None = None,
        input_modalities: tuple[str, ...] = (),
        parallel_tool_calls: bool | None = None,
        network_policy=None,
        query_params: tuple[tuple[str, str], ...] | Mapping[str, str] = (),
        command_auth: Mapping[str, Any] | None = None,
        stream_idle_timeout_ms: int | None = None,
        request_max_retries: int | None = None,
        stream_max_retries: int | None = None,
    ) -> None:
        self._api_key = api_key
        self._provider_id = str(provider_id or "anthropic").strip() or "anthropic"
        self._proxy_mode = normalize_provider_proxy_mode(proxy_mode)
        from backend.application_network import application_network_policy
        self._application_network = network_policy if network_policy is not None else application_network_policy()
        self._model = model
        self._model_instructions = model_instructions
        self._tool_mode = tool_mode
        self._declared_hosted_web_search_support = supports_hosted_web_search
        self._input_modalities = input_modalities
        self._parallel_tool_calls = parallel_tool_calls
        self._small_fast_model = str(small_fast_model or "").strip()
        self._base_url = base_url
        self._max_tokens = max(1, max_tokens or 8_000)
        self._context_window = context_window
        self._context_window_source = context_window_source
        self._context_window_verified = context_window_verified
        self._max_context_window = max_context_window
        self._max_context_window_source = max_context_window_source
        self._max_context_window_verified = max_context_window_verified
        self._thinking_budget = thinking_budget
        self._configured_thinking_budget = thinking_budget
        self._configured_reasoning_effort = reasoning_effort.strip().lower()
        self._reasoning_effort_levels = tuple(dict.fromkeys(
            str(level).strip().lower() for level in reasoning_effort_levels if str(level).strip()
        ))
        self._reasoning_effort = (
            self._configured_reasoning_effort
            if self._configured_reasoning_effort in self.supported_reasoning_efforts()
            else ""
        )
        if self._reasoning_effort == "off":
            self.apply_reasoning_policy(ReasoningPolicy(level="off"))
        self._use_auth_token = use_auth_token
        self._default_headers = {
            str(key): str(value)
            for key, value in dict(default_headers or {}).items()
            if str(key).strip()
        }
        if isinstance(query_params, Mapping):
            self._query_params: tuple[tuple[str, str], ...] = tuple(
                (str(key), str(value))
                for key, value in query_params.items()
                if str(key).strip()
            )
        else:
            self._query_params = tuple(
                (str(key), str(value))
                for key, value in tuple(query_params or ())
                if str(key).strip()
            )
        self._command_auth: dict[str, Any] | None = (
            dict(command_auth) if isinstance(command_auth, Mapping) else None
        )
        self._stream_idle_timeout_seconds: float | None = (
            max(0.001, float(stream_idle_timeout_ms) / 1000.0)
            if isinstance(stream_idle_timeout_ms, (int, float))
            and not isinstance(stream_idle_timeout_ms, bool)
            and stream_idle_timeout_ms > 0
            else None
        )
        self._request_max_retries: int | None = (
            min(100, max(0, int(request_max_retries)))
            if isinstance(request_max_retries, int) and not isinstance(request_max_retries, bool)
            else None
        )
        self._stream_max_retries: int | None = (
            min(100, max(0, int(stream_max_retries)))
            if isinstance(stream_max_retries, int) and not isinstance(stream_max_retries, bool)
            else None
        )
        # Cache editing is enabled only when the caller supplies the exact
        # provider-declared beta header; MiniCode never guesses it.
        self._cache_editing_beta_header = str(cache_editing_beta_header or "").strip()
        self._cache_editing_states: dict[str, _CacheEditingState] = {}
        # Latch 1h-cache eligibility per conversation so configuration reloads
        # cannot change cache-control bytes in the middle of a session.
        self._cache_ttl_1h_latches: dict[str, bool] = {}
        self._http_client: httpx.AsyncClient | None = None
        self._tool_schema_cache = {}

    def supports_hosted_web_search(self) -> bool:
        from backend.llm.provider_contracts import hosted_web_search_supported

        return hosted_web_search_supported(
            wire_api="anthropic",
            base_url=self._base_url,
            declared=self._declared_hosted_web_search_support,
        )

    def hosted_web_search_supports_blocked_domains(self) -> bool:
        return self.supports_hosted_web_search()

    def supported_reasoning_efforts(self) -> tuple[str, ...]:
        if self._reasoning_effort_levels:
            return tuple(dict.fromkeys(("off", *self._reasoning_effort_levels)))
        return ("off", "high")

    def apply_reasoning_policy(self, policy: ReasoningPolicy) -> None:
        super().apply_reasoning_policy(policy)
        self._thinking_budget = (
            self._configured_thinking_budget
            if policy.level not in {"", "off"}
            else None
        )
        if self._configured_reasoning_effort or self._reasoning_effort_levels:
            self._reasoning_effort = (
                policy.wire_level
                if policy.level not in {"", "off"}
                and policy.wire_level in self.supported_reasoning_efforts()
                and policy.wire_level != "off"
                else ""
            )

    async def aclose(self) -> None:
        self._cache_editing_states.clear()
        self._cache_ttl_1h_latches.clear()
        http_client = self._http_client
        self._http_client = None
        if http_client is not None:
            await http_client.aclose()

    @property
    def capabilities(self) -> ProviderCapabilities:
        return capabilities_from_anthropic_adapter(self)

    @staticmethod
    def _cache_editing_scope_key(
        metadata: dict[str, Any] | None = None,
        *,
        conversation_id: str = "",
    ) -> str:
        clean = sanitize_llm_request_metadata(metadata)
        key = str(
            conversation_id
            or clean.get("conversation_id")
            or clean.get("minicode_session_id")
            or clean.get("session_id")
            or "adapter-default"
        ).strip()
        return key or "adapter-default"

    def _cache_editing_state(
        self,
        metadata: dict[str, Any] | None = None,
        *,
        conversation_id: str = "",
    ) -> _CacheEditingState:
        key = self._cache_editing_scope_key(
            metadata,
            conversation_id=conversation_id,
        )
        state = self._cache_editing_states.get(key)
        if state is None:
            state = _CacheEditingState()
            self._cache_editing_states[key] = state
        return state

    def _cache_ttl_1h_for_metadata(self, metadata: dict[str, Any] | None) -> bool:
        key = self._cache_editing_scope_key(metadata)
        latched = self._cache_ttl_1h_latches.get(key)
        if latched is None:
            latched = _cache_ttl_1h_enabled()
            self._cache_ttl_1h_latches[key] = latched
        return latched

    def queue_cache_deletions(
        self,
        tool_call_ids: list[str] | tuple[str, ...],
        *,
        conversation_id: str = "",
    ) -> bool:
        """Queue provider-native deletions when the configured provider supports them."""
        if not self._cache_editing_beta_header:
            return False
        state = self._cache_editing_state(conversation_id=conversation_id)
        if state.disabled_reason:
            return False
        known = set(state.pending_deletions)
        known.update(
            str(edit.get("cache_reference") or "")
            for _, _, block in state.pinned_edits
            for edit in block.get("edits", [])
            if isinstance(edit, dict)
        )
        for raw_id in tool_call_ids:
            call_id = str(raw_id or "").strip()
            if call_id and call_id not in known:
                state.pending_deletions.append(call_id)
                known.add(call_id)
        return True

    def reset_prompt_cache_editing(self, *, conversation_id: str = "") -> None:
        """Drop cache-edit pins after a local cold-cache prefix rewrite."""

        key = self._cache_editing_scope_key(conversation_id=conversation_id)
        self._cache_editing_states.pop(key, None)
        self._cache_ttl_1h_latches.pop(key, None)

    async def stream_chat(
        self,
        messages: list[LLMMessage],
        tools: list[dict[str, Any]] | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        stream = self._stream_chat_with_context(
            messages,
            tools=tools,
            metadata=metadata,
            context=None,
        )
        try:
            async for event in stream:
                yield event
        finally:
            await stream.aclose()

    async def _stream_chat_with_context(
        self,
        messages: list[LLMMessage],
        tools: list[dict[str, Any]] | None = None,
        metadata: dict[str, Any] | None = None,
        *,
        context: LLMSideCallContext | None = None,
        max_tokens: int | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """流式调用 Claude Messages API。"""
        self.validate_media_input(messages)
        # 分离 system prompt + 消息交替保证
        system_text, api_messages = self._convert_messages(messages)
        side_options = context.options if context is not None else None
        prompt_cache_enabled = (
            side_options is None or side_options.enable_prompt_cache
        )
        explicit_side_model = str(side_options.model_override or "").strip() if side_options is not None else ""
        model = (
            explicit_side_model
            if explicit_side_model
            else (
                self.small_fast_model_id()
                if side_options is not None and side_options.use_small_fast_model
                else self._model
            )
        )
        requested_max_tokens = (
            max_tokens
            if max_tokens is not None
            else side_options.max_tokens
            if side_options is not None
            else None
        )
        max_output_tokens = (
            min(self._max_tokens, max(1, requested_max_tokens))
            if requested_max_tokens is not None
            else self._max_tokens
        )
        # Prompt estimates decide when the harness attempts compaction. They
        # cannot silently reduce the requested answer/thinking budget. A real
        # context-window rejection drives the existing provider recovery.

        anthropic_tools = self._convert_tools_cached(tools or []) if tools else []
        cache_editing_state = (
            self._cache_editing_state(metadata)
            if prompt_cache_enabled and self._cache_editing_beta_header
            else _CacheEditingState()
        )
        cache_ttl_1h = (
            self._cache_ttl_1h_for_metadata(metadata)
            if prompt_cache_enabled
            else False
        )

        # Add cache-control breakpoints only for requests that explicitly keep
        # prompt caching enabled.
        pending_cache_deletions = (
            tuple(cache_editing_state.pending_deletions)
            if prompt_cache_enabled
            else ()
        )
        cache_editing_enabled = bool(
            prompt_cache_enabled
            and self._cache_editing_beta_header
            and not cache_editing_state.disabled_reason
        )
        if prompt_cache_enabled:
            cached_messages, cached_tools, new_cache_edit_pin = (
                self._add_cache_breakpoints(
                    api_messages,
                    anthropic_tools if tools else None,
                    cache_editing=cache_editing_enabled,
                    new_cache_deletions=pending_cache_deletions,
                    pinned_cache_edits=tuple(cache_editing_state.pinned_edits),
                    skip_cache_write=bool(
                        (metadata or {}).get("prompt_cache_skip_write")
                    ),
                    ttl_1h=cache_ttl_1h,
                )
            )
        else:
            cached_messages = api_messages
            cached_tools = anthropic_tools if tools else None
            new_cache_edit_pin = None

        kwargs: dict[str, Any] = {
            "model": model,
            "max_tokens": max_output_tokens,
            "messages": cached_messages,
            "stream": True,
        }
        request_metadata = _anthropic_request_metadata(metadata)
        if request_metadata:
            kwargs["metadata"] = request_metadata

        # 1h cache TTL requires the provider's extended-cache beta header.
        if prompt_cache_enabled and cache_ttl_1h:
            kwargs["extra_headers"] = {
                "anthropic-beta": _EXTENDED_CACHE_TTL_BETA_HEADER
            }
        if cache_editing_enabled:
            extra_headers = dict(kwargs.get("extra_headers") or {})
            existing_beta = str(extra_headers.get("anthropic-beta") or "").strip()
            beta_values = [
                value
                for value in (existing_beta, self._cache_editing_beta_header)
                if value
            ]
            extra_headers["anthropic-beta"] = ",".join(dict.fromkeys(beta_values))
            kwargs["extra_headers"] = extra_headers

        # System prompt: split stable/dynamic blocks with cache_control on
        # the stable prefix so Anthropic caches it across turns.
        if system_text:
            kwargs["system"] = (
                    self._build_system_blocks(system_text, ttl_1h=cache_ttl_1h)
                if prompt_cache_enabled
                else system_text
            )

        # Extended thinking（Claude 4+）
        model_id = str(model or "").lower()
        is_adaptive_model = _is_adaptive_thinking_model(model_id)
        forced_tool_choice = bool(side_options is not None and side_options.hosted_web_search)
        disable_reasoning = self.current_reasoning_effort() == "off" or (
            side_options is not None and side_options.disable_reasoning
        )
        explicit_effort = (
            self._reasoning_effort
            if (self._reasoning_effort and model == self._model and not disable_reasoning and not forced_tool_choice)
            else ""
        )
        if disable_reasoning:
            # Omission preserves the provider default; explicit off must disable it.
            kwargs["thinking"] = {"type": "disabled"}
        elif (
            not forced_tool_choice
            and max_output_tokens > 1
            and (
                self._should_enable_thinking(messages, anthropic_tools, model=model)
                or (is_adaptive_model and bool(explicit_effort))
            )
        ):
            # Anthropic rejects budget_tokens >= max_tokens. Keep the requested
            # budget inside the wire contract instead of retrying a modified
            # request after rejection. Newer model families use adaptive
            # thinking plus output_config.effort instead of a token budget.
            # Capability decisions must follow the model actually placed on
            # the wire. Side queries may select small_fast_model, which can be
            # a different Claude generation from the primary model.
            if is_adaptive_model:
                kwargs["thinking"] = {"type": "adaptive"}
                effort = explicit_effort or _adaptive_thinking_effort(self._thinking_budget)
                if effort:
                    kwargs["output_config"] = {"effort": effort}
            else:
                budget_tokens = min(self._thinking_budget, max_output_tokens - 1)
                if budget_tokens >= 1024:
                    kwargs["thinking"] = {"type": "enabled", "budget_tokens": budget_tokens}
            if anthropic_tools and "thinking" in kwargs:
                # Interleaved thinking is required for tool-use turns with
                # thinking enabled (cc betas.ts INTERLEAVED_THINKING_BETA_HEADER).
                extra_headers = dict(kwargs.get("extra_headers") or {})
                existing_beta = str(extra_headers.get("anthropic-beta") or "").strip()
                beta_values = [
                    value
                    for value in (existing_beta, "interleaved-thinking-2025-05-14")
                    if value
                ]
                extra_headers["anthropic-beta"] = ",".join(dict.fromkeys(beta_values))
                kwargs["extra_headers"] = extra_headers

        # Validated effort is independent of thinking mode; declared custom
        # providers can support it with a budget or without a thinking block.
        if explicit_effort:
            kwargs.setdefault("output_config", {})["effort"] = explicit_effort

        if tools and cached_tools:
            kwargs["tools"] = cached_tools
            kwargs["tool_choice"] = {"type": "auto"}
            if self.capabilities.parallel_tool_calls is False:
                kwargs["tool_choice"]["disable_parallel_tool_use"] = True

        output_schema = (
            side_options.output_schema if side_options is not None
            else self.model_request_policy().final_output_json_schema
        )
        if output_schema is not None:
            output_config = dict(kwargs.get("output_config") or {})
            output_config["format"] = {
                "type": "json_schema",
                "schema": output_schema,
            }
            kwargs["output_config"] = output_config
            extra_headers = dict(kwargs.get("extra_headers") or {})
            existing_beta = str(extra_headers.get("anthropic-beta") or "").strip()
            beta_values = [
                value
                for value in (
                    existing_beta,
                    "structured-outputs-2025-12-15",
                )
                if value
            ]
            extra_headers["anthropic-beta"] = ",".join(
                dict.fromkeys(beta_values)
            )
            kwargs["extra_headers"] = extra_headers

        if side_options is not None and side_options.hosted_web_search:
            if side_options.web_search_indexed_web_access is not None:
                raise RuntimeError("Indexed web search is unavailable for the Anthropic Messages search tool")
            if not side_options.web_search_external_web_access:
                raise RuntimeError("Cached web search is unavailable for the Anthropic Messages search tool")
            if not self.supports_hosted_web_search():
                raise RuntimeError(
                    "Hosted web search is unavailable for this Anthropic-compatible provider"
                )
            if (
                side_options.web_search_allowed_domains
                and side_options.web_search_blocked_domains
            ):
                raise ValueError("Cannot combine allowed_domains and blocked_domains")
            hosted_tool: dict[str, Any] = {
                "type": "web_search_20250305",
                "name": "web_search",
                "max_uses": 8,
            }
            if side_options.web_search_allowed_domains:
                hosted_tool["allowed_domains"] = list(
                    side_options.web_search_allowed_domains
                )
            if side_options.web_search_blocked_domains:
                hosted_tool["blocked_domains"] = list(
                    side_options.web_search_blocked_domains
                )
            if side_options.web_search_user_location:
                hosted_tool["user_location"] = dict(side_options.web_search_user_location)
            request_tools = list(kwargs.get("tools") or [])
            request_tools.append(hosted_tool)
            kwargs["tools"] = request_tools
            kwargs["tool_choice"] = {"type": "tool", "name": "web_search"}
            # Anthropic rejects forced tool_choice combined with enabled/adaptive thinking.
            thinking_cfg = kwargs.get("thinking")
            if isinstance(thinking_cfg, Mapping) and thinking_cfg.get("type") in {"enabled", "adaptive"}:
                kwargs.pop("thinking", None)
            output_cfg = kwargs.get("output_config")
            if isinstance(output_cfg, dict) and "effort" in output_cfg:
                output_cfg.pop("effort", None)
                if not output_cfg:
                    kwargs.pop("output_config", None)

        stream = self._stream_messages(kwargs, metadata=metadata)
        try:
            async for event in stream:
                if event.type == StreamEventType.DONE:
                    self._commit_cache_edit_request(
                        cache_editing_state,
                        pending_cache_deletions,
                        new_cache_edit_pin,
                    )
                yield event
        except ExtensionStaleError:
            raise
        except Exception as exc:
            logger.error("Anthropic Messages transport failed: %s", sanitize_llm_error_message(exc, include_provider_details=False))
            yield _anthropic_exception_error_event(
                exc,
                provider=self._provider_id,
            )
        finally:
            await stream.aclose()
        return

    def _append_query_params(self, url: str) -> str:
        if not self._query_params:
            return url
        from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

        parts = urlsplit(url)
        existing = parse_qsl(parts.query, keep_blank_values=True)
        existing_keys = {key for key, _ in existing}
        merged = list(existing)
        for key, value in self._query_params:
            if key not in existing_keys:
                merged.append((key, value))
                existing_keys.add(key)
        return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(merged), parts.fragment))

    def _messages_url(self) -> str:
        endpoint = (self._base_url or "https://api.anthropic.com/v1").rstrip("/")
        if endpoint.endswith("/v1/messages") or endpoint.endswith("/messages"):
            return self._append_query_params(endpoint)
        if not endpoint.endswith("/v1"):
            endpoint = f"{endpoint}/v1"
        return self._append_query_params(f"{endpoint}/messages")

    @staticmethod
    def _merge_beta_header_values(first: Any, second: Any) -> str:
        tokens: list[str] = []
        seen: set[str] = set()
        for raw in (first, second):
            for part in str(raw or "").split(","):
                token = part.strip()
                if token and token not in seen:
                    seen.add(token)
                    tokens.append(token)
        return ",".join(tokens)

    @classmethod
    def _merge_headers_ci(
        cls,
        base: Mapping[str, Any],
        override: Mapping[str, Any],
    ) -> dict[str, Any]:
        """Merge HTTP headers case-insensitively and union ``anthropic-beta`` values."""
        merged: dict[str, Any] = dict(base)
        for raw_key, raw_value in override.items():
            key = str(raw_key)
            lower = key.casefold()
            existing_key = next(
                (candidate for candidate in merged if str(candidate).casefold() == lower),
                None,
            )
            if lower == "anthropic-beta":
                existing_val = merged.pop(existing_key) if existing_key is not None else ""
                combined = cls._merge_beta_header_values(existing_val, raw_value)
                if combined:
                    merged["anthropic-beta"] = combined
                continue
            if existing_key is not None and existing_key != key:
                merged.pop(existing_key, None)
            merged[key] = raw_value
        return merged

    def _request_headers(self) -> dict[str, str]:
        return {
            str(k): str(v)
            for k, v in self._merge_headers_ci(
                self._transport_headers(),
                self._default_headers,
            ).items()
        }

    def _transport_headers(self) -> dict[str, str]:
        headers = {
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        }
        if self._use_auth_token and self._api_key:
            headers["Authorization"] = f"Bearer {self._api_key}"
        elif self._api_key and not any(
            name.casefold() == "authorization" for name in self._default_headers
        ):
            headers["x-api-key"] = self._api_key
        return headers

    def _get_http_client(self) -> httpx.AsyncClient:
        if self._http_client is None:
            from backend.application_network import application_http_client
            http_options: dict[str, Any] = {
                "timeout": None,
                "follow_redirects": False,
            }
            if self._command_auth is not None:
                from backend.llm.command_auth import CommandBearerAuth

                http_options["auth"] = CommandBearerAuth(
                    dict(self._command_auth),
                    network_policy=self._application_network,
                )
            # Provider request liveness is owned by the turn/stream policy;
            # this transport must not introduce a second idle timeout.
            self._http_client = application_http_client(
                self._messages_url(),
                policy=self._application_network,
                proxy_mode=self._proxy_mode,
                **http_options,
            )
        return self._http_client

    async def _prepare_message_request(
        self,
        payload: dict[str, Any],
        *,
        metadata: dict[str, Any] | None,
    ) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
        transformed_payload = await emit_provider_lifecycle_request(
            metadata,
            dict(payload),
        )
        wire_payload = dict(transformed_payload)
        body = dict(wire_payload)
        extra_headers = body.pop("extra_headers", None)
        headers: dict[str, Any] = dict(self._request_headers())
        if isinstance(extra_headers, dict):
            headers = self._merge_headers_ci(headers, extra_headers)
        if isinstance(metadata, dict):
            existing_lower = {str(k).casefold() for k in headers}
            for header_name, meta_keys in (
                ("traceparent", ("traceparent", "ws_request_header_traceparent")),
                ("tracestate", ("tracestate", "ws_request_header_tracestate")),
            ):
                if header_name not in existing_lower:
                    for meta_key in meta_keys:
                        raw_val = str(metadata.get(meta_key) or "").strip()
                        if raw_val and "\r" not in raw_val and "\n" not in raw_val:
                            headers[header_name] = raw_val
                            existing_lower.add(header_name)
                            break
        headers = await emit_provider_lifecycle_headers(metadata, headers)
        return wire_payload, body, headers

    async def _stream_messages(
        self,
        kwargs: dict[str, Any],
        *,
        metadata: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """Stream the MiniCode Anthropic Messages wire protocol."""
        pending_tool_calls: list[ToolCallEvent] = []
        current_tool_id = ""
        current_tool_name = ""
        current_tool_args = ""
        current_tool_initial_input: dict[str, Any] | None = None
        _delta_bytes_since_emit = 0
        usage = UsageInfo()
        usage_reported = False
        provider_usage_metadata: dict[str, Any] = {}
        stop_reason = ""
        saw_message_start = False
        saw_message_delta = False
        saw_message_stop = False
        seen_content_indices: set[int] = set()
        seen_tool_ids: set[str] = set()
        provider_content_blocks: list[dict[str, Any]] = []
        current_provider_block: dict[str, Any] | None = None
        current_provider_input_json = ""
        current_reasoning_item: dict[str, Any] | None = None
        current_message_id = ""
        current_content_index: int | None = None
        current_content_kind = ""
        current_content_item_id = ""
        current_content_ignored = False
        search_sources: list[tuple[str, str]] = []
        public_citations: list[dict[str, Any]] = []
        refusal_metadata: dict[str, str] = {}
        container_metadata: dict[str, str] = {}

        try:
            # extra_headers belongs to the request envelope, not the JSON body.
            wire_payload, body, headers = await self._prepare_message_request(
                kwargs,
                metadata=metadata,
            )
            request_model = str(wire_payload.get("model") or self._model)
            async with self._get_http_client().stream(
                "POST",
                self._messages_url(),
                headers=headers,
                json=body,
            ) as response:
                if response is not None:
                    await emit_provider_lifecycle_response(
                        metadata,
                        int(getattr(response, "status_code", 200) or 200),
                        getattr(response, "headers", {}),
                    )
                    if int(getattr(response, "status_code", 200) or 200) >= 400:
                        await response.aread()
                        response.raise_for_status()
                    malformed_budget = SSEMalformedBudget()
                    sse_iter = iter_sse_data(response).__aiter__()
                    while True:
                        try:
                            if self._stream_idle_timeout_seconds is not None:
                                raw_payload = await asyncio.wait_for(
                                    sse_iter.__anext__(),
                                    timeout=self._stream_idle_timeout_seconds,
                                )
                            else:
                                raw_payload = await sse_iter.__anext__()
                        except StopAsyncIteration:
                            break
                        payload_text = raw_payload.strip()
                        if not payload_text:
                            continue
                        if payload_text == "[DONE]":
                            if saw_message_stop:
                                break
                            continue
                        try:
                            event = json.loads(payload_text)
                        except json.JSONDecodeError:
                            malformed_budget.reject(payload_text)
                            continue
                        malformed_budget.accept()

                        if not isinstance(event, dict):
                            yield _anthropic_stream_protocol_error(
                                "invalid_event_envelope",
                                event_type="invalid",
                                provider=self._provider_id,
                            )
                            return

                        event_type = str(event.get("type") or "")
                        if event_type == "ping":
                            yield StreamEvent(type=StreamEventType.TRANSPORT_ACTIVITY)
                            continue
                        if saw_message_stop:
                            yield _anthropic_stream_protocol_error(
                                "late_event_after_message_stop",
                                event_type=event_type,
                                provider=self._provider_id,
                            )
                            return
                        if event_type == "error":
                            yield _anthropic_declared_error_event(
                                event,
                                provider=self._provider_id,
                            )
                            return
                        if event_type != "message_start" and not saw_message_start:
                            yield _anthropic_stream_protocol_error(
                                "event_before_message_start",
                                event_type=event_type,
                                provider=self._provider_id,
                            )
                            return
                        if saw_message_delta and event_type in {
                            "content_block_start",
                            "content_block_delta",
                            "content_block_stop",
                        }:
                            yield _anthropic_stream_protocol_error(
                                "content_event_after_message_delta",
                                event_type=event_type,
                                provider=self._provider_id,
                            )
                            return

                        if event_type == "message_start":
                            if saw_message_start:
                                yield _anthropic_stream_protocol_error(
                                    "duplicate_message_start",
                                    event_type=event_type,
                                    provider=self._provider_id,
                                )
                                return
                            saw_message_start = True
                            message = (
                                event.get("message")
                                if isinstance(event.get("message"), dict)
                                else {}
                            )
                            current_message_id = (
                                str(message.get("id") or "")
                                if isinstance(message, dict)
                                else ""
                            )
                            if isinstance(message, dict):
                                refusal_metadata.update(
                                    _anthropic_refusal_metadata(
                                        message.get("stop_details")
                                    )
                                )
                                container_metadata.update(
                                    _anthropic_container_metadata(
                                        message.get("container")
                                    )
                                )
                            usage_obj = (
                                message.get("usage")
                                if isinstance(message, dict)
                                else {}
                            )
                            if isinstance(usage_obj, dict) and usage_obj:
                                usage_reported = True
                                provider_usage_metadata.update(
                                    _anthropic_usage_metadata(usage_obj)
                                )
                                usage = UsageInfo(
                                    input_tokens=_get_usage_field(
                                        usage_obj, "input_tokens"
                                    ),
                                    output_tokens=_get_usage_field(
                                        usage_obj, "output_tokens"
                                    ),
                                    cache_creation_input_tokens=_get_usage_field(
                                        usage_obj, "cache_creation_input_tokens"
                                    ),
                                    cache_read_input_tokens=_get_usage_field(
                                        usage_obj, "cache_read_input_tokens"
                                    ),
                                    cache_deleted_input_tokens=_get_usage_field(
                                        usage_obj, "cache_deleted_input_tokens"
                                    ),
                                    # Anthropic reports cache reads separately from input_tokens.
                                    input_includes_cache_read=False,
                                    input_includes_cache_write=False,
                                    cost_usd=_get_usage_cost_usd(usage_obj),
                                )
                                yield StreamEvent(
                                    type=StreamEventType.USAGE,
                                    usage=usage,
                                    raw={"provider": self._provider_id, "model": request_model, "usage": dict(provider_usage_metadata)},
                                )
                            stop_reason = (
                                str(message.get("stop_reason") or "")
                                if isinstance(message, dict)
                                else ""
                            )

                        elif event_type == "content_block_start":
                            raw_received_index = event.get("index")
                            received_index = (
                                raw_received_index
                                if isinstance(raw_received_index, int)
                                and not isinstance(raw_received_index, bool)
                                and raw_received_index >= 0
                                else None
                            )
                            if current_content_kind:
                                yield _anthropic_stream_protocol_error(
                                    "nested_content_block_start",
                                    event_type=event_type,
                                    current_index=current_content_index,
                                    received_index=received_index,
                                    current_kind=current_content_kind,
                                    provider=self._provider_id,
                                )
                                return
                            if received_index is None:
                                yield _anthropic_stream_protocol_error(
                                    "invalid_content_index",
                                    event_type=event_type,
                                    provider=self._provider_id,
                                )
                                return
                            if received_index in seen_content_indices:
                                yield _anthropic_stream_protocol_error(
                                    "duplicate_content_index",
                                    event_type=event_type,
                                    received_index=received_index,
                                    provider=self._provider_id,
                                )
                                return
                            seen_content_indices.add(received_index)
                            block = (
                                event.get("content_block")
                                if isinstance(event.get("content_block"), dict)
                                else {}
                            )
                            block_type = str(block.get("type") or "")
                            if not block_type:
                                yield _anthropic_stream_protocol_error(
                                    "unknown_content_block",
                                    event_type=event_type,
                                    received_index=received_index,
                                    current_kind=block_type,
                                    provider=self._provider_id,
                                )
                                return
                            current_content_index = received_index
                            current_content_kind = block_type
                            if block_type not in _ANTHROPIC_STREAM_CONTENT_TYPES:
                                # Forward compatibility: track and skip unknown
                                # content block types introduced by upstream API
                                # versions instead of aborting the entire turn.
                                logger.debug(
                                    "Ignoring unknown Anthropic content block type %r at index %s",
                                    block_type,
                                    received_index,
                                )
                                current_content_ignored = True
                                current_provider_block = None
                                current_provider_input_json = ""
                                current_content_item_id = f"{current_message_id or 'anthropic'}:content:{received_index}"
                                continue
                            current_content_ignored = False
                            current_provider_block = (
                                _detached_anthropic_content_block(block)
                            )
                            current_provider_input_json = ""
                            index_label = (
                                current_content_index
                                if current_content_index is not None
                                else "unknown"
                            )
                            current_content_item_id = f"{current_message_id or 'anthropic'}:content:{index_label}"
                            if block.get("type") == "tool_use":
                                current_tool_id = str(block.get("id") or "")
                                current_tool_name = str(block.get("name") or "")
                                current_tool_id = current_tool_id.strip()
                                current_tool_name = current_tool_name.strip()
                                if not current_tool_id:
                                    yield _anthropic_stream_protocol_error(
                                        "missing_tool_call_id",
                                        event_type=event_type,
                                        received_index=received_index,
                                        provider=self._provider_id,
                                    )
                                    return
                                if not current_tool_name:
                                    yield _anthropic_stream_protocol_error(
                                        "missing_tool_name",
                                        event_type=event_type,
                                        received_index=received_index,
                                        provider=self._provider_id,
                                    )
                                    return
                                if current_tool_id in seen_tool_ids:
                                    yield _anthropic_stream_protocol_error(
                                        "duplicate_tool_call_id",
                                        event_type=event_type,
                                        received_index=received_index,
                                        provider=self._provider_id,
                                    )
                                    return
                                seen_tool_ids.add(current_tool_id)
                                current_tool_args = ""
                                if "input" not in block:
                                    # Compatible gateways may omit `input` on
                                    # content_block_start and stream all JSON via
                                    # input_json_delta.
                                    current_tool_initial_input = {}
                                else:
                                    current_tool_initial_input = (
                                        _detached_anthropic_tool_input(block.get("input"))
                                    )
                                if current_tool_initial_input is None:
                                    yield _anthropic_stream_protocol_error(
                                        "invalid_tool_input",
                                        event_type=event_type,
                                        received_index=received_index,
                                        provider=self._provider_id,
                                    )
                                    return
                                _delta_bytes_since_emit = 0
                                yield StreamEvent(
                                    type=StreamEventType.TOOL_CALL_START,
                                    tool_call_start=ToolCallStartEvent(
                                        id=current_tool_id,
                                        name=current_tool_name,
                                        index=len(pending_tool_calls),
                                    ),
                                )
                            elif block.get("type") in {"thinking", "redacted_thinking"}:
                                current_reasoning_item = current_provider_block or {
                                    key: value
                                    for key, value in block.items()
                                    if key in {
                                        "type",
                                        "thinking",
                                        "signature",
                                        "data",
                                    }
                                }
                                current_provider_block = current_reasoning_item
                                yield StreamEvent(
                                    type=StreamEventType.THINKING_CHUNK,
                                    content=(
                                        str(block.get("thinking") or "")
                                        if block.get("type") == "thinking"
                                        else ""
                                    ),
                                    item_id=current_content_item_id,
                                    content_index=current_content_index,
                                    content_kind="thinking",
                                    lifecycle="start",
                                )
                            elif block.get("type") == "text":
                                yield StreamEvent(
                                    type=StreamEventType.TEXT_CHUNK,
                                    content=str(block.get("text") or ""),
                                    item_id=current_content_item_id,
                                    content_index=current_content_index,
                                    content_kind="text",
                                    lifecycle="start",
                                )
                            elif block.get("type") == "web_search_tool_result":
                                for source in _anthropic_web_search_sources(block):
                                    if source not in search_sources:
                                        search_sources.append(source)
                            for citation in _anthropic_public_citations(
                                block.get("citations")
                            ):
                                if citation not in public_citations:
                                    public_citations.append(citation)
                            activity = _anthropic_provider_activity(
                                block,
                                activity_id=current_content_item_id,
                            )
                            if activity is not None:
                                yield StreamEvent(
                                    type=StreamEventType.PROVIDER_ACTIVITY,
                                    provider_activity=activity,
                                )

                        elif event_type == "content_block_delta":
                            raw_received_index = event.get("index")
                            received_index = (
                                raw_received_index
                                if isinstance(raw_received_index, int)
                                and not isinstance(raw_received_index, bool)
                                and raw_received_index >= 0
                                else None
                            )
                            if received_index is None:
                                yield _anthropic_stream_protocol_error(
                                    "invalid_content_index",
                                    event_type=event_type,
                                    current_index=current_content_index,
                                    current_kind=current_content_kind,
                                    provider=self._provider_id,
                                )
                                return
                            if not current_content_kind:
                                yield _anthropic_stream_protocol_error(
                                    "content_delta_without_start",
                                    event_type=event_type,
                                    received_index=received_index,
                                    provider=self._provider_id,
                                )
                                return
                            if (
                                current_content_index is not None
                                and received_index is not None
                                and received_index != current_content_index
                            ):
                                yield _anthropic_stream_protocol_error(
                                    "content_index_mismatch",
                                    event_type=event_type,
                                    current_index=current_content_index,
                                    received_index=received_index,
                                    current_kind=current_content_kind,
                                    provider=self._provider_id,
                                )
                                return
                            if current_content_ignored:
                                continue
                            delta = (
                                event.get("delta")
                                if isinstance(event.get("delta"), dict)
                                else {}
                            )
                            delta_type = str(delta.get("type") or "")
                            delta_protocol_code = (
                                _anthropic_content_delta_protocol_code(
                                    current_content_kind,
                                    delta_type,
                                )
                            )
                            if delta_protocol_code == "unknown_content_delta" and delta_type:
                                logger.debug(
                                    "Ignoring unknown Anthropic content delta type %r for block %r",
                                    delta_type,
                                    current_content_kind,
                                )
                                continue
                            if delta_protocol_code:
                                yield _anthropic_stream_protocol_error(
                                    delta_protocol_code,
                                    event_type=event_type,
                                    current_index=current_content_index,
                                    received_index=received_index,
                                    current_kind=current_content_kind,
                                    delta_type=delta_type,
                                    provider=self._provider_id,
                                )
                                return
                            if delta_type == "text_delta":
                                text = str(delta.get("text") or "")
                                if text:
                                    if current_provider_block is not None:
                                        current_provider_block["text"] = str(
                                            current_provider_block.get("text") or ""
                                        ) + text
                                    yield StreamEvent(
                                        type=StreamEventType.TEXT_CHUNK,
                                        content=text,
                                        item_id=current_content_item_id,
                                        content_index=current_content_index,
                                        content_kind="text",
                                    )
                            elif delta_type in {"thinking_delta", "signature_delta"}:
                                thinking = str(
                                    delta.get("thinking") or delta.get("text") or ""
                                )
                                signature = str(delta.get("signature") or "")
                                if current_reasoning_item is not None:
                                    if thinking:
                                        current_reasoning_item["thinking"] = (
                                            str(
                                                current_reasoning_item.get("thinking")
                                                or ""
                                            )
                                            + thinking
                                        )
                                    if signature:
                                        current_reasoning_item["signature"] = (
                                            str(
                                                current_reasoning_item.get("signature")
                                                or ""
                                            )
                                            + signature
                                        )
                                if thinking:
                                    yield StreamEvent(
                                        type=StreamEventType.THINKING_CHUNK,
                                        content=thinking,
                                        raw={"provider_reasoning_type": delta_type},
                                        item_id=current_content_item_id,
                                        content_index=current_content_index,
                                        content_kind="thinking",
                                    )
                            elif delta_type == "input_json_delta":
                                partial = str(delta.get("partial_json") or "")
                                current_provider_input_json += partial
                                if current_tool_id:
                                    current_tool_args += partial
                                    _delta_bytes_since_emit += len(partial)
                                    if _delta_bytes_since_emit >= _DELTA_DEBOUNCE_BYTES:
                                        _delta_bytes_since_emit = 0
                                        yield StreamEvent(
                                            type=StreamEventType.TOOL_CALL_DELTA,
                                            tool_call_delta=ToolCallDeltaEvent(
                                                id=current_tool_id,
                                                partial_arguments=current_tool_args,
                                            ),
                                        )
                            elif delta_type == "citations_delta":
                                citation = _detached_anthropic_value(
                                    delta.get("citation")
                                )
                                if current_provider_block is not None and isinstance(
                                    citation, dict
                                ):
                                    citations = current_provider_block.setdefault(
                                        "citations", []
                                    )
                                    if isinstance(citations, list):
                                        citations.append(citation)
                                for public_citation in _anthropic_public_citations(
                                    delta.get("citation")
                                ):
                                    if public_citation not in public_citations:
                                        public_citations.append(public_citation)
                            elif delta_type == "compaction_delta":
                                if current_provider_block is not None:
                                    for field_name in (
                                        "content",
                                        "encrypted_content",
                                    ):
                                        fragment = delta.get(field_name)
                                        if isinstance(fragment, str) and fragment:
                                            current_provider_block[field_name] = str(
                                                current_provider_block.get(
                                                    field_name
                                                )
                                                or ""
                                            ) + fragment

                        elif event_type == "content_block_stop":
                            completed_tool = None
                            raw_received_index = event.get("index")
                            received_index = (
                                raw_received_index
                                if isinstance(raw_received_index, int)
                                and not isinstance(raw_received_index, bool)
                                and raw_received_index >= 0
                                else None
                            )
                            if received_index is None:
                                yield _anthropic_stream_protocol_error(
                                    "invalid_content_index",
                                    event_type=event_type,
                                    current_index=current_content_index,
                                    current_kind=current_content_kind,
                                    provider=self._provider_id,
                                )
                                return
                            if not current_content_kind:
                                yield _anthropic_stream_protocol_error(
                                    "content_stop_without_start",
                                    event_type=event_type,
                                    received_index=received_index,
                                    provider=self._provider_id,
                                )
                                return
                            if (
                                current_content_index is not None
                                and received_index is not None
                                and received_index != current_content_index
                            ):
                                yield _anthropic_stream_protocol_error(
                                    "content_index_mismatch",
                                    event_type=event_type,
                                    current_index=current_content_index,
                                    received_index=received_index,
                                    current_kind=current_content_kind,
                                    provider=self._provider_id,
                                )
                                return
                            if current_content_kind in {
                                "text",
                                "thinking",
                                "redacted_thinking",
                            }:
                                yield StreamEvent(
                                    type=(
                                        StreamEventType.TEXT_CHUNK
                                        if current_content_kind == "text"
                                        else StreamEventType.THINKING_CHUNK
                                    ),
                                    item_id=current_content_item_id,
                                    content_index=current_content_index,
                                    content_kind=(
                                        "text"
                                        if current_content_kind == "text"
                                        else "thinking"
                                    ),
                                    lifecycle="end",
                                )
                            if current_tool_id and current_tool_name:
                                try:
                                    arguments = (
                                        json.loads(current_tool_args)
                                        if current_tool_args
                                        else dict(current_tool_initial_input or {})
                                    )
                                except (json.JSONDecodeError, TypeError):
                                    from backend.llm.json_repair import repair_tool_json

                                    arguments = repair_tool_json(current_tool_args) or {
                                        "_raw": current_tool_args
                                    }
                                    arguments_repaired = True
                                else:
                                    arguments_repaired = False
                                if not isinstance(arguments, dict):
                                    yield _anthropic_stream_protocol_error(
                                        "invalid_tool_input", event_type=event_type,
                                        received_index=received_index, provider=self._provider_id,
                                    )
                                    return
                                pending_tool_calls.append(
                                    ToolCallEvent(
                                        id=current_tool_id,
                                        name=current_tool_name,
                                        arguments=arguments,
                                        arguments_repaired=arguments_repaired,
                                    )
                                )
                                completed_tool = pending_tool_calls[-1]
                                current_tool_id = ""
                                current_tool_name = ""
                                current_tool_args = ""
                                current_tool_initial_input = None
                            if current_provider_block is not None:
                                block_type = str(
                                    current_provider_block.get("type") or ""
                                )
                                if block_type in {
                                    "tool_use",
                                    "server_tool_use",
                                    "mcp_tool_use",
                                }:
                                    if block_type == "tool_use" and completed_tool is not None and isinstance(completed_tool.arguments, dict):
                                        # Keep repaired or parsed tool_use arguments
                                        # in provider_content_blocks so multi-turn
                                        # continuation replays the exact executed input.
                                        current_provider_block["input"] = dict(completed_tool.arguments)
                                    elif current_provider_input_json:
                                        try:
                                            provider_input = json.loads(
                                                current_provider_input_json
                                            )
                                        except (json.JSONDecodeError, TypeError):
                                            from backend.llm.json_repair import repair_tool_json

                                            provider_input = repair_tool_json(
                                                current_provider_input_json
                                            )
                                        if isinstance(provider_input, dict):
                                            current_provider_block["input"] = provider_input
                                if (
                                    block_type in {"server_tool_use", "mcp_tool_use"}
                                    and current_provider_input_json
                                ):
                                    activity = _anthropic_provider_activity(
                                        current_provider_block,
                                        activity_id=current_content_item_id,
                                    )
                                    if activity is not None:
                                        yield StreamEvent(
                                            type=StreamEventType.PROVIDER_ACTIVITY,
                                            provider_activity=activity,
                                        )
                                if block_type == "compaction":
                                    activity = _anthropic_provider_activity(
                                        current_provider_block,
                                        activity_id=current_content_item_id,
                                        terminal=True,
                                    )
                                    if activity is not None:
                                        yield StreamEvent(
                                            type=StreamEventType.PROVIDER_ACTIVITY,
                                            provider_activity=activity,
                                        )
                                provider_content_blocks.append(
                                    current_provider_block
                                )
                            if completed_tool is not None:
                                yield StreamEvent(
                                    type=StreamEventType.TOOL_CALL,
                                    tool_calls=[completed_tool], tool_calls_final=False,
                                    tool_calls_committed=True,
                                    provider_items=_anthropic_provider_message_item(provider_content_blocks),
                                )
                            current_provider_block = None
                            current_provider_input_json = ""
                            current_reasoning_item = None
                            current_content_index = None
                            current_content_kind = ""
                            current_content_item_id = ""
                            current_content_ignored = False

                        elif event_type == "message_delta":
                            if current_content_kind:
                                yield _anthropic_stream_protocol_error(
                                    "message_delta_with_open_block",
                                    event_type=event_type,
                                    current_index=current_content_index,
                                    current_kind=current_content_kind,
                                    provider=self._provider_id,
                                )
                                return
                            # The provider documents one or more message_delta
                            # events for top-level changes to the final Message
                            # object; each may repeat the cumulative usage and
                            # stop_reason, and none may end the stream.
                            saw_message_delta = True
                            delta = (
                                event.get("delta")
                                if isinstance(event.get("delta"), dict)
                                else {}
                            )
                            if isinstance(delta, dict) and delta.get("stop_reason"):
                                stop_reason = str(delta.get("stop_reason") or "")
                            if isinstance(delta, dict):
                                refusal_metadata.update(
                                    _anthropic_refusal_metadata(
                                        delta.get("stop_details")
                                    )
                                )
                                container_metadata.update(
                                    _anthropic_container_metadata(
                                        delta.get("container")
                                    )
                                )
                            usage_obj = (
                                event.get("usage")
                                if isinstance(event.get("usage"), dict)
                                else {}
                            )
                            if (
                                isinstance(usage_obj, dict)
                                and usage_obj.get("output_tokens") is not None
                            ):
                                usage_reported = True
                                provider_usage_metadata.update(
                                    _anthropic_usage_metadata(
                                        usage_obj,
                                        existing=provider_usage_metadata,
                                    )
                                )
                                usage = UsageInfo(
                                    input_tokens=_anthropic_usage_value_or_existing(
                                        usage_obj,
                                        "input_tokens",
                                        usage.normalized_ordinary_input_tokens,
                                    ),
                                    output_tokens=_anthropic_usage_value_or_existing(
                                        usage_obj,
                                        "output_tokens",
                                        usage.output_tokens,
                                    ),
                                    cache_creation_input_tokens=(
                                        _anthropic_usage_value_or_existing(
                                            usage_obj,
                                            "cache_creation_input_tokens",
                                            usage.cache_creation_input_tokens,
                                        )
                                    ),
                                    cache_read_input_tokens=(
                                        _anthropic_usage_value_or_existing(
                                            usage_obj,
                                            "cache_read_input_tokens",
                                            usage.cache_read_input_tokens,
                                        )
                                    ),
                                    cache_deleted_input_tokens=(
                                        _anthropic_usage_value_or_existing(
                                            usage_obj,
                                            "cache_deleted_input_tokens",
                                            usage.cache_deleted_input_tokens,
                                        )
                                    ),
                                    input_includes_cache_read=False,
                                    input_includes_cache_write=False,
                                    cost_usd=(
                                        reported_cost
                                        if (reported_cost := _get_usage_cost_usd(usage_obj)) is not None
                                        else usage.cost_usd
                                    ),
                                )
                                yield StreamEvent(
                                    type=StreamEventType.USAGE,
                                    usage=usage,
                                    raw={"provider": self._provider_id, "model": request_model, "usage": dict(provider_usage_metadata)},
                                )
                        elif event_type == "message_stop":
                            if current_content_kind:
                                yield _anthropic_stream_protocol_error(
                                    "message_stop_with_open_block",
                                    event_type=event_type,
                                    current_index=current_content_index,
                                    current_kind=current_content_kind,
                                    provider=self._provider_id,
                                )
                                return
                            if not saw_message_delta:
                                yield _anthropic_stream_protocol_error(
                                    "message_stop_without_delta",
                                    event_type=event_type,
                                    provider=self._provider_id,
                                )
                                return
                            saw_message_stop = True
                            break
                        else:
                            if not event_type:
                                yield _anthropic_stream_protocol_error(
                                    "unknown_stream_event",
                                    event_type=event_type,
                                    provider=self._provider_id,
                                )
                                return
                            # Forward compatibility: ignore unknown non-empty
                            # SSE event types instead of aborting the turn.
                            logger.debug(
                                "Ignoring unknown Anthropic SSE event type %r",
                                event_type,
                            )
                            continue
        except ExtensionStaleError:
            raise
        except Exception as exc:
            logger.error("Anthropic Messages transport failed: %s", sanitize_llm_error_message(exc, include_provider_details=False))
            yield _anthropic_exception_error_event(
                exc,
                provider=self._provider_id,
            )
            return

        if not saw_message_stop:
            logger.error("Anthropic Messages stream ended before message_stop")
            yield StreamEvent(
                type=StreamEventType.ERROR,
                content="MiniCode Anthropic Messages 流式响应在完成前中断",
                raw={
                    "provider": self._provider_id,
                    "event_type": "eof_without_message_stop",
                    "provider_error_type": "network",
                    "error_type": "api",
                },
            )
            return

        protocol_error = _anthropic_tool_protocol_error(
            stop_reason,
            pending_tool_calls,
        )
        if protocol_error:
            yield StreamEvent(
                type=StreamEventType.ERROR,
                content=protocol_error,
                raw={
                    "provider": self._provider_id,
                    "event_type": "tool_stop_reason_mismatch",
                    "stop_reason": stop_reason,
                    "tool_call_count": len(pending_tool_calls),
                    "provider_error_type": "protocol",
                    "error_type": "api",
                },
            )
            return

        if pending_tool_calls:
            yield StreamEvent(
                type=StreamEventType.TOOL_CALL, tool_calls=pending_tool_calls
            )
        if stop_reason == "max_tokens":
            logger.warning("Claude 响应因 max_tokens 截断")
        usage_metadata = {
            **provider_usage_metadata,
            "input_tokens": usage.normalized_ordinary_input_tokens,
            "output_tokens": usage.output_tokens,
            "cache_creation_input_tokens": usage.cache_creation_input_tokens,
            "cache_read_input_tokens": usage.cache_read_input_tokens,
            "cache_deleted_input_tokens": usage.cache_deleted_input_tokens,
        }
        request_summary = await asyncio.to_thread(
            _anthropic_safe_request_summary_from_payload, wire_payload, metadata)
        done_raw: dict[str, Any] = {
            "provider": self._provider_id,
            "model": request_summary["model"],
            "stop_reason": stop_reason,
            **({"usage": usage_metadata} if usage_reported else {}),
            "request_summary": request_summary or {},
            "search_sources": [
                {"title": title, "url": url}
                for title, url in search_sources
            ],
        }
        if public_citations:
            done_raw["citations"] = public_citations
        if refusal_metadata:
            done_raw["refusal"] = refusal_metadata
        if container_metadata:
            done_raw["container"] = container_metadata
        yield StreamEvent(
            type=StreamEventType.DONE,
            usage=usage if usage_reported else None,
            finish_reason=stop_reason,
            response_id=current_message_id,
            raw=done_raw,
            provider_items=_anthropic_provider_message_item(
                provider_content_blocks
            ),
        )

    async def simple_chat(
        self,
        messages: list[LLMMessage],
        *,
        max_tokens: int | None = None,
    ) -> str:
        """Consume the normal Messages stream and return its completed text."""
        return await self._simple_chat_with_context(
            messages,
            max_tokens=max_tokens,
            context=None,
        )

    async def _side_query_chat(
        self,
        messages: list[LLMMessage],
        *,
        context: LLMSideCallContext,
    ) -> str:
        return await self._simple_chat_with_context(
            messages,
            max_tokens=context.options.max_tokens,
            context=context,
        )

    async def _simple_chat_with_context(
        self,
        messages: list[LLMMessage],
        *,
        max_tokens: int | None,
        context: LLMSideCallContext | None,
    ) -> str:
        side_options = context.options if context is not None else None
        explicit_side_model = str(side_options.model_override or "").strip() if side_options is not None else ""
        model = (
            explicit_side_model
            if explicit_side_model
            else (
                self.small_fast_model_id()
                if side_options is not None and side_options.use_small_fast_model
                else self._model
            )
        )
        self.annotate_side_call(
            context,
            provider=self._provider_id,
            model_id=model,
        )
        text_parts: list[str] = []
        search_sources: list[tuple[str, str]] = []
        hosted_search = side_options is not None and side_options.hosted_web_search
        saw_search_result = False
        usage: UsageInfo | None = None
        reported_raw_usage: dict[str, Any] | None = None
        saw_done = False
        stream = self._stream_chat_with_context(
            messages,
            metadata=context.request_metadata() if context is not None else None,
            context=context,
            max_tokens=max_tokens,
        )
        try:
            async for event in stream:
                if event.usage is not None:
                    usage = event.usage
                    if "usage" in event.raw:
                        reported_raw_usage = event.raw["usage"]
                    model = str(event.raw.get("model") or model)
                if event.type == StreamEventType.TEXT_CHUNK and event.content:
                    text_parts.append(event.content)
                elif event.type == StreamEventType.DONE:
                    usage = event.usage or usage
                    if event.finish_reason in {"max_tokens", "model_context_window_exceeded"}:
                        raise RuntimeError(f"Incomplete Anthropic completion returned, reason: {event.finish_reason}")
                    saw_done = True
                    if hosted_search:
                        for block in _anthropic_replay_content(event.provider_items) or []:
                            if block.get("type") != "web_search_tool_result":
                                continue
                            result_content = block.get("content")
                            if isinstance(result_content, Mapping) and result_content.get("type") == "web_search_tool_result_error":
                                raise RuntimeError(f"Hosted web search failed: {result_content.get('error_code')}")
                            saw_search_result = True
                    raw_sources = event.raw.get("search_sources")
                    if isinstance(raw_sources, list):
                        for source in raw_sources:
                            if not isinstance(source, Mapping):
                                continue
                            title = str(source.get("title") or "").strip()
                            url = str(source.get("url") or "").strip()
                            if url and (title, url) not in search_sources:
                                search_sources.append((title, url))
                elif event.type == StreamEventType.ERROR:
                    failure = RuntimeError(event.content or "Claude stream failed")
                    for key in (
                        "status_code",
                        "retry_after_seconds",
                        "provider_error_type",
                        "provider_error_code",
                        "provider_error_schema_type",
                    ):
                        value = event.raw.get(key)
                        if value is not None:
                            setattr(failure, key, value)
                    raise failure

            if not saw_done:
                raise RuntimeError("Claude stream ended before message_stop")
            if hosted_search and not saw_search_result:
                raise RuntimeError("Hosted web search returned no web_search_tool_result")
        finally:
            await stream.aclose()
            self.record_non_stream_usage(
                usage,
                provider=self._provider_id,
                model_id=model,
                input_includes_cache_read=False,
                input_includes_cache_write=False,
                context=context,
                raw_usage=reported_raw_usage,
                model_cost=getattr(self, '_request_model_costs', {}).get(model),
                completed=bool(saw_done),
            )

        raw_text = "".join(text_parts)
        preserve_whitespace = bool(side_options is not None and side_options.preserve_whitespace)
        text = raw_text if preserve_whitespace else raw_text.strip()
        if search_sources:
            source_lines = ["Sources:"]
            source_lines.extend(
                f"- {title or url}: {url}" for title, url in search_sources
            )
            text = f"{text}\n\n{chr(10).join(source_lines)}" if preserve_whitespace else f"{text}\n\n{chr(10).join(source_lines)}".strip()

        if not text:
            if hosted_search:
                return "Search completed with no results."
            raise RuntimeError("Claude 返回空内容")

        return text

    # ── 消息格式转换 ──────────────────────────────────────

    @staticmethod
    def _build_system_blocks(
        system_text: str,
        *,
        ttl_1h: bool | None = None,
    ) -> list[dict[str, Any]]:
        """Split system prompt into cache-stable and dynamic blocks.

        The stable prefix gets a ``cache_control`` breakpoint. Project and
        path-matched instructions are user-level context; legacy persisted
        system prompts may still carry a conditional-rules boundary.
        Request-scoped context remains unmarked by default.
        Tool definitions and the conversation checkpoint are marked separately
        by ``_add_cache_breakpoints``.
        """
        split = split_sys_prompt_prefix(system_text)
        cache_control = _cache_control(ttl_1h)
        blocks: list[dict[str, Any]] = []
        if split.stable_prefix.strip():
            blocks.append(
                {
                    "type": "text",
                    "text": split.stable_prefix,
                    "cache_control": dict(cache_control),
                }
            )
        if CONDITIONAL_RULES_BOUNDARY in split.dynamic_suffix:
            context, rules = split.dynamic_suffix.split(CONDITIONAL_RULES_BOUNDARY, 1)
            context = context.rstrip("\n")
            rules = rules.lstrip("\n")
            if context.strip():
                blocks.append({"type": "text", "text": context, "cache_control": dict(cache_control)})
            if rules.strip():
                blocks.append({"type": "text", "text": rules})
        elif split.dynamic_suffix.strip():
            blocks.append({"type": "text", "text": split.dynamic_suffix})
        if not blocks:
            blocks.append(
                {
                    "type": "text",
                    "text": system_text,
                    "cache_control": dict(cache_control),
                }
            )
        return blocks

    def _commit_cache_edit_request(
        self,
        state: _CacheEditingState,
        consumed_ids: tuple[str, ...],
        new_pin: tuple[int, str, dict[str, Any]] | None,
    ) -> None:
        if consumed_ids:
            consumed = set(consumed_ids)
            state.pending_deletions = [
                call_id
                for call_id in state.pending_deletions
                if call_id not in consumed
            ]
        if new_pin is not None and all(
            existing[2] != new_pin[2] for existing in state.pinned_edits
        ):
            state.pinned_edits.append(new_pin)

    @staticmethod
    def _add_cache_breakpoints(
        api_messages: list[dict[str, Any]],
        anthropic_tools: list[dict[str, Any]] | None = None,
        *,
        cache_editing: bool = False,
        new_cache_deletions: tuple[str, ...] = (),
        pinned_cache_edits: tuple[tuple[int, str, dict[str, Any]], ...] = (),
        skip_cache_write: bool = False,
        ttl_1h: bool | None = None,
    ) -> tuple[
        list[dict[str, Any]],
        list[dict[str, Any]],
        tuple[int, str, dict[str, Any]] | None,
    ]:
        """Add cache_control breakpoints to messages and tools.

        Mirrors cc's ``addCacheBreakpoints``:
        1. Exactly one message-level cache_control marker on the last message.
        2. One cache_control marker on the last tool definition.
        3. tool_result blocks strictly before the last cache_control marker get
           ``cache_reference: tool_use_id`` to improve cache-hit tracking.
        With path-matched rules, ``_build_system_blocks`` adds a second system
        breakpoint. The four segments are the stable system prefix, shared
        workspace context, tool definitions, and growing conversation history.
        """
        cache_control = _cache_control(ttl_1h)

        def message_anchor(message: dict[str, Any]) -> str:
            raw = json.dumps(
                message,
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
                default=str,
            )
            return hashlib.sha256(raw.encode("utf-8")).hexdigest()

        def _is_cacheable_block(block: Any) -> bool:
            if not isinstance(block, dict):
                return False
            block_type = str(block.get("type") or "")
            if block_type in {"thinking", "redacted_thinking", "cache_edits"}:
                return False
            if block_type == "text" and not str(block.get("text") or ""):
                return False
            return True

        messages = [dict(msg) for msg in api_messages]
        marker_index = len(messages) - 2 if skip_cache_write else len(messages) - 1
        placed_marker_index = -1
        for idx in range(min(marker_index, len(messages) - 1), -1, -1):
            candidate = messages[idx]
            content = candidate.get("content")
            if isinstance(content, list) and content:
                cacheable_block_idx = next(
                    (
                        b_idx
                        for b_idx in range(len(content) - 1, -1, -1)
                        if _is_cacheable_block(content[b_idx])
                    ),
                    -1,
                )
                if cacheable_block_idx >= 0:
                    blocks = [dict(block) if isinstance(block, dict) else block for block in content]
                    blocks[cacheable_block_idx]["cache_control"] = dict(cache_control)
                    candidate["content"] = blocks
                    placed_marker_index = idx
                    break
            elif isinstance(content, str) and content:
                candidate["content"] = [
                    {
                        "type": "text",
                        "text": content,
                        "cache_control": dict(cache_control),
                    }
                ]
                placed_marker_index = idx
                break

        if placed_marker_index >= 0:
            # Add cache_reference to tool_result blocks strictly before the
            # last cache_control marker (cc claude.ts addCacheBreakpoints:
            # "The API requires cache_reference to appear before or on the
            # last cache_control — we use strict before"). Opt-in: cc only
            # sends this under the cache-editing beta (useCachedMC), not on
            # the public Messages API. Only user messages carry tool_results.
            if cache_editing:
                for msg in messages[:placed_marker_index]:
                    if msg.get("role") != "user":
                        continue
                    content = msg.get("content")
                    if not isinstance(content, list):
                        continue
                    new_blocks: list[Any] = []
                    changed = False
                    for block in content:
                        if (
                            isinstance(block, dict)
                            and block.get("type") == "tool_result"
                            and block.get("tool_use_id")
                            and "cache_reference" not in block
                        ):
                            new_block = dict(block)
                            new_block["cache_reference"] = block["tool_use_id"]
                            new_blocks.append(new_block)
                            changed = True
                        else:
                            new_blocks.append(block)
                    if changed:
                        msg["content"] = new_blocks

        new_pin: tuple[int, str, dict[str, Any]] | None = None
        if cache_editing:
            message_anchors = [message_anchor(message) for message in api_messages]
            seen_references: set[str] = set()

            def insert_edits(message_index: int, block: dict[str, Any]) -> None:
                message = messages[message_index]
                if message.get("role") != "user":
                    return
                content = message.get("content")
                if not isinstance(content, list):
                    content = [{"type": "text", "text": str(content or "")}]
                edits = []
                for edit in block.get("edits", []):
                    reference = (
                        str(edit.get("cache_reference") or "")
                        if isinstance(edit, dict)
                        else ""
                    )
                    if reference and reference not in seen_references:
                        edits.append({"type": "delete", "cache_reference": reference})
                        seen_references.add(reference)
                if not edits:
                    return
                insert_at = 0
                while (
                    insert_at < len(content)
                    and isinstance(content[insert_at], dict)
                    and content[insert_at].get("type") == "tool_result"
                ):
                    insert_at += 1
                next_content = [
                    dict(item) if isinstance(item, dict) else item for item in content
                ]
                next_content.insert(insert_at, {"type": "cache_edits", "edits": edits})
                message["content"] = next_content

            for message_index, anchor, block in pinned_cache_edits:
                resolved_index = int(message_index)
                if not (
                    0 <= resolved_index < len(messages)
                    and message_anchors[resolved_index] == anchor
                ):
                    resolved_index = next(
                        (
                            index
                            for index, candidate in enumerate(message_anchors)
                            if candidate == anchor
                        ),
                        -1,
                    )
                if resolved_index >= 0 and isinstance(block, dict):
                    insert_edits(resolved_index, block)

            if new_cache_deletions:
                block = {
                    "type": "cache_edits",
                    "edits": [
                        {"type": "delete", "cache_reference": call_id}
                        for call_id in new_cache_deletions
                    ],
                }
                for message_index in range(len(messages) - 1, -1, -1):
                    if messages[message_index].get("role") == "user":
                        insert_edits(message_index, block)
                        new_pin = (message_index, message_anchors[message_index], block)
                        break

        tools = list(anthropic_tools or [])
        if tools:
            tools[-1] = dict(tools[-1])
            tools[-1]["cache_control"] = dict(cache_control)

        return messages, tools, new_pin

    @staticmethod
    def _convert_messages(
        messages: list[LLMMessage],
    ) -> tuple[str, list[dict[str, Any]]]:
        """
        将 LLMMessage 列表转换为 Anthropic Messages API 格式。

        Anthropic 要求：
          1. system prompt 是顶级字段
          2. user / assistant 严格交替
          3. tool_result 以 user 角色发送，紧跟 assistant(tool_use)
          4. 连续多条 tool_result 需合并为一条 user 消息
        """
        from backend.llm.native_compaction import require_native_context_origin
        require_native_context_origin(messages)
        system_parts: list[str] = []
        accepting_leading_instructions = True
        raw_messages: list[dict[str, Any]] = []
        current_user = next((message for message in reversed(messages) if message.is_user_input), None)
        if current_user is None:
            current_user = next((message for message in reversed(messages) if message.role == "user"), None)
        protected_media_ids: set[int] = set()

        # 第一遍：提取 system + 初步转换
        deferred_tool_notes: list[str] = []

        def _flush_deferred_tool_notes() -> None:
            if not deferred_tool_notes:
                return
            for note in deferred_tool_notes:
                raw_messages.append({"role": "user", "content": note})
            deferred_tool_notes.clear()

        for msg in messages:
            if msg.role != "tool":
                _flush_deferred_tool_notes()
            if msg.role in {"system", "developer"}:
                if accepting_leading_instructions:
                    if msg.content:
                        system_parts.append(msg.content)
                elif msg.content:
                    # Keep mid-history developer and system deltas in place as
                    # trailing user messages so Anthropic Prompt Cache prefix
                    # stays invariant and instruction order is preserved.
                    raw_messages.append({"role": "user", "content": msg.content})
                continue

            accepting_leading_instructions = False

            if msg.role == "user":
                text_parts = msg.user_text_parts()
                if msg.images or msg.documents or len(text_parts) > 1:
                    parts: list[dict[str, Any]] = []
                    parts.extend({"type": "text", "text": text} for text in text_parts)
                    for img in msg.images:
                        media_type = img.get("media_type") or "image/png"
                        data = img.get("data") or ""
                        if not data:
                            continue
                        parts.append(
                            {
                                "type": "image",
                                "source": {
                                    "type": "base64",
                                    "media_type": media_type,
                                    "data": data,
                                },
                            }
                        )
                    for doc in msg.documents:
                        media_type = doc.get("media_type") or "application/pdf"
                        data = doc.get("data") or ""
                        if not data:
                            continue
                        parts.append(
                            {
                                "type": "document",
                                "source": {
                                    "type": "base64",
                                    "media_type": media_type,
                                    "data": data,
                                },
                            }
                        )
                    if msg is current_user:
                        protected_media_ids.update(id(part) for part in parts if part["type"] in {"image", "document"})
                    raw_messages.append(
                        {"role": "user", "content": parts or msg.content}
                    )
                else:
                    raw_messages.append({"role": "user", "content": "".join(text_parts)})

            elif msg.role == "assistant":
                native_content = _anthropic_replay_content(msg.provider_items)
                if native_content is not None:
                    # pause_turn and ordinary tool trajectories replay the exact
                    # provider assistant content, preserving interleaved text,
                    # thinking signatures and hosted server-tool blocks. The
                    # provider-neutral content/tool_calls fields are projections
                    # of this same item and must not be appended a second time.
                    content_parts = native_content
                else:
                    content_parts = []
                    for item in msg.provider_items:
                        item_type = str(item.get("type") or "")
                        if item_type in {"thinking", "redacted_thinking"}:
                            content_parts.append(dict(item))
                    if msg.content:
                        content_parts.append({"type": "text", "text": msg.content})
                    if msg.tool_calls:
                        for tc in msg.tool_calls:
                            content_parts.append(
                                {
                                    "type": "tool_use",
                                    "id": tc.id,
                                    "name": tc.name,
                                    "input": tc.arguments,
                                }
                            )
                if content_parts:
                    raw_messages.append(
                        {
                            "role": "assistant",
                            "content": content_parts,
                        }
                    )

            elif msg.role == "tool":
                if msg.content_kind == "code_mode.notify":
                    # Defer notify text until after all contiguous tool_result
                    # blocks so assistant(tool_use) is immediately followed by
                    # tool_result(s) and merged cleanly into a single user turn.
                    call_label = f" ({msg.tool_call_id})" if msg.tool_call_id else ""
                    deferred_tool_notes.append(
                        f"[code_mode notify{call_label}]\n{msg.content}"
                    )
                    continue
                native_output = msg.native_tool_output if msg.native_tool_output is not None else msg.code_mode_output
                if native_output is not None:
                    from backend.mcp.result_projection import mcp_output_images, mcp_text_output

                    if not isinstance(native_output, str) and any(item["type"] == "input_audio" for item in native_output):
                        raise ValueError("Anthropic does not support native audio tool output; use Responses")
                    tool_text = mcp_text_output(native_output)
                    tool_images = mcp_output_images(native_output)
                elif msg.mcp_output is not None:
                    from backend.mcp.result_projection import mcp_output_images, mcp_text_output

                    tool_text = mcp_text_output(msg.mcp_output)
                    tool_images = mcp_output_images(msg.mcp_output)
                else:
                    tool_text = msg.content
                    tool_images = list(msg.images)
                raw_messages.append(
                    {
                        "role": "tool_result",
                        "tool_use_id": msg.tool_call_id or "",
                        "content": tool_text,
                        "is_error": bool(getattr(msg, "is_error", False)),
                        "images": tool_images,
                    }
                )

        _flush_deferred_tool_notes()

        # 第二遍：保证 user/assistant 交替 + 合并连续 tool_result
        api_messages: list[dict[str, Any]] = []
        i = 0

        while i < len(raw_messages):
            msg = raw_messages[i]

            if msg["role"] == "tool_result":
                # 合并连续的 tool_result 为一条 user 消息
                def _tool_result_block(m: dict[str, Any]) -> dict[str, Any]:
                    # Render inline images (cc FileReadTool image block) as
                    # Anthropic image blocks inside the tool_result content; fall
                    # back to a plain string when there are none.
                    images = m.get("images") or []
                    if images:
                        blocks: list[dict[str, Any]] = []
                        for img in images:
                            if img.get("data"):
                                blocks.append(
                                    {
                                        "type": "image",
                                        "source": {
                                            "type": "base64",
                                            "media_type": img.get("media_type")
                                            or "image/png",
                                            "data": img["data"],
                                        },
                                    }
                                )
                        if m["content"]:
                            blocks.append({"type": "text", "text": m["content"]})
                        content: Any = blocks or m["content"]
                    else:
                        content = m["content"]
                    block = {
                        "type": "tool_result",
                        "tool_use_id": m["tool_use_id"],
                        "content": content,
                    }
                    # Anthropic is_error (cc messages.ts): mark failed tool results.
                    if m.get("is_error"):
                        block["is_error"] = True
                    return block

                tool_results: list[dict[str, Any]] = [_tool_result_block(msg)]
                j = i + 1
                while (
                    j < len(raw_messages) and raw_messages[j]["role"] == "tool_result"
                ):
                    tool_results.append(_tool_result_block(raw_messages[j]))
                    j += 1
                if api_messages and api_messages[-1]["role"] == "user":
                    # Anthropic forbids consecutive user messages and requires
                    # tool_result blocks to lead any text/image blocks in that turn.
                    prev = api_messages[-1]
                    prev_blocks = (
                        list(prev["content"])
                        if isinstance(prev["content"], list)
                        else ([{"type": "text", "text": prev["content"]}] if prev["content"] else [])
                    )
                    prev_tool_results = [
                        b for b in prev_blocks if isinstance(b, dict) and b.get("type") == "tool_result"
                    ]
                    prev_other = [
                        b for b in prev_blocks if not (isinstance(b, dict) and b.get("type") == "tool_result")
                    ]
                    prev["content"] = prev_tool_results + tool_results + prev_other
                else:
                    api_messages.append({"role": "user", "content": tool_results})
                i = j

            elif msg["role"] == "user":
                if api_messages and api_messages[-1]["role"] == "user":
                    # 合并连续 user 消息
                    prev = api_messages[-1]
                    if isinstance(prev["content"], str) and isinstance(
                        msg["content"], str
                    ):
                        prev["content"] += "\n\n" + msg["content"]
                    else:
                        prev_blocks = (
                            list(prev["content"])
                            if isinstance(prev["content"], list)
                            else ([{"type": "text", "text": prev["content"]}] if prev["content"] else [])
                        )
                        curr_blocks = (
                            list(msg["content"])
                            if isinstance(msg["content"], list)
                            else ([{"type": "text", "text": msg["content"]}] if msg["content"] else [])
                        )
                        prev["content"] = prev_blocks + curr_blocks
                else:
                    api_messages.append(msg)
                i += 1

            elif msg["role"] == "assistant":
                if api_messages and api_messages[-1]["role"] == "assistant":
                    # 合并连续 assistant 消息
                    prev = api_messages[-1]
                    prev_content = (
                        prev["content"]
                        if isinstance(prev["content"], list)
                        else [{"type": "text", "text": prev["content"]}]
                    )
                    curr_content = (
                        msg["content"]
                        if isinstance(msg["content"], list)
                        else [{"type": "text", "text": msg["content"]}]
                    )
                    prev["content"] = prev_content + curr_content
                else:
                    api_messages.append(msg)
                i += 1
            else:
                i += 1

        # 安全检查：确保第一条是 user
        if api_messages and api_messages[0]["role"] != "user":
            api_messages.insert(0, {"role": "user", "content": "(conversation start)"})

        system_text = "\n\n".join(system_parts)
        return system_text, _strip_excess_anthropic_media(api_messages, protected_media_ids=protected_media_ids)

    def _should_enable_thinking(
        self,
        messages: list[LLMMessage],
        anthropic_tools: list[dict[str, Any]],
        *,
        model: str | None = None,
    ) -> bool:
        del messages, anthropic_tools
        if self._thinking_budget and self._thinking_budget > 0:
            return True
        effective_model = str(model or self._model or "").lower()
        return bool(
            _is_adaptive_thinking_model(effective_model)
            and self._reasoning_effort
            and self.current_reasoning_effort() != "off"
            and (model is None or model == self._model)
        )

    @staticmethod
    def _convert_tools(tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """
        将 OpenAI function-calling 格式转换为 Anthropic tool_use 格式。

        OpenAI:
          {"type": "function", "function": {"name": ..., "description": ..., "parameters": ...}}

        Anthropic:
          {"name": ..., "description": ..., "input_schema": ...}
        """
        anthropic_tools = []
        tools = canonicalize_tool_schemas(tools)
        for tool in tools:
            func = tool.get("function", {})
            if not func:
                continue

            at: dict[str, Any] = {
                "name": func.get("name", ""),
                "description": func.get("description", ""),
                "input_schema": anthropic_tool_input_schema(func.get(
                    "parameters", {"type": "object", "properties": {}}
                )),
            }
            anthropic_tools.append(at)

        return anthropic_tools

    def _convert_tools_cached(
        self, tools: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """Convert tools with session-level schema caching.

        Cache the complete wire contract. Descriptions include live capability
        and routing instructions, so they cannot be frozen across toolset changes.
        """
        result: list[dict[str, Any]] = []
        tools = canonicalize_tool_schemas(tools)
        for tool in tools:
            func = tool.get("function", {})
            if not func:
                continue
            name = str(func.get("name", "")).strip()
            if not name:
                continue
            cache_key = f"{name}:{_json_fingerprint(func)}"
            cached = self._tool_schema_cache.get(cache_key)
            if cached is not None:
                result.append(cached)
                continue
            at = self._convert_tools([tool])[0]
            self._tool_schema_cache[cache_key] = at
            result.append(at)
        return result

    def estimate_tool_tokens(self, tools: list[dict[str, Any]] | None) -> int:
        return estimate_tool_schema_tokens(self._convert_tools_cached(tools)) if tools else 0

    def clear_tool_schema_cache(self) -> None:
        """Clear the session-scoped tool schema cache (on /clear, /compact)."""
        self._tool_schema_cache.clear()
