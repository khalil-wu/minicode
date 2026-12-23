"""Session utility mixin for WebSocketSession."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
from typing import Any
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.async_cleanup import to_thread_cancel_safe


_UNSET_SETTING = object()
_VALID_PERSONALITIES = frozenset({"", "default", "friendly", "pragmatic", "none"})


def normalize_service_tier_value(value: Any) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ValueError("service_tier must be a catalog ID or default")
    tier = value.strip()
    if tier.lower() in {"off", "standard", "normal", "default"}:
        return ""
    return "fast" if tier.lower() == "on" else tier


def normalize_personality_value(value: Any) -> str:
    if value is None:
        return ""
    personality = str(value).strip().lower()
    if personality not in _VALID_PERSONALITIES:
        raise ValueError(
            f"Unsupported personality '{value}'. Use friendly, pragmatic, none, or default."
        )
    return "" if personality == "default" else personality


class SessionCommandHandlersMixin:
    """Shared session utilities used by flat websocket handlers."""

    def _register_command_handlers(self) -> None:
        from backend.commands.slash_commands import register_all_slash_commands
        from backend.ws.handlers import register_domain_handlers

        register_all_slash_commands(self.command_registry,
            self.session_lifecycle.workspace_root_for_conversation(), resolve_active_workspace=False)
        register_domain_handlers(self)

    def refresh_llm_selection(self, *, prefer_config: bool = False, config_snapshot=None) -> None:
        """Restore the visible selection without changing a running query's client."""
        from backend.services.llm_config_service import refresh_llm_selection_state
        from backend.config import (
            get_active_provider_id,
            get_provider_profile_settings,
            load_config,
        )
        from backend.ws.agent_runner import (
            _resolver_accepts_positional_arguments,
            _runtime_get_provider,
        )

        workspace_root = self.session_lifecycle.workspace_root_for_conversation()
        scoped_config = config_snapshot if config_snapshot is not None else load_config(cwd=workspace_root, resolve_credentials=False)
        scoped_settings = (
            scoped_config.config_layer_stack.effective_config()
            if scoped_config.config_layer_stack is not None
            else None
        )
        provider_resolver = self._resolve_llm_provider
        models_resolver = self._resolve_available_models
        models_source_resolver = self._resolve_models_source

        def resolve_provider() -> str:
            resolved = (
                provider_resolver(scoped_settings)
                if _resolver_accepts_positional_arguments(provider_resolver, scoped_settings)
                else provider_resolver()
            )
            if resolved == "custom" and isinstance(scoped_settings, dict):
                active_id = get_active_provider_id(scoped_settings)
                if active_id and active_id != "custom":
                    return active_id
            return resolved

        def resolve_models(provider: str) -> Any:
            if _resolver_accepts_positional_arguments(
                models_resolver,
                provider,
                scoped_settings,
            ):
                return models_resolver(provider, scoped_settings)
            return models_resolver(provider)

        def resolve_models_source(provider: str) -> str:
            if _resolver_accepts_positional_arguments(
                models_source_resolver,
                provider,
                scoped_settings,
            ):
                return str(models_source_resolver(provider, scoped_settings))
            return str(models_source_resolver(provider))

        model_runtime = self._model_runtime_for_conversation(self.active_conversation_id)
        if model_runtime is not None:
            model_runtime.refresh(settings_snapshot=scoped_settings)
        conversation = self.conversation_repo.get_conversation_summary(self.active_conversation_id) if self.active_conversation_id else None
        task_selection = conversation.model_selection if conversation is not None else {}
        if task_selection and not prefer_config:
            provider = task_selection["provider"]
            builtin_provider = provider in {"openai", "anthropic", "custom"}
            profile_exists = bool(
                isinstance(scoped_settings, dict)
                and get_provider_profile_settings(
                    provider,
                    scoped_settings,
                    resolve_credentials=False,
                )
                is not None
            )
            self.provider = provider
            self.selected_model = task_selection["model"]
            self._model_override_active = True
            self._provider_override_active = provider != resolve_provider()
            runtime_provider = _runtime_get_provider(model_runtime, provider)
            self.available_models = (
                [model.id for model in model_runtime.get_models(provider)]
                if model_runtime is not None
                else list(resolve_models(provider))
                if (builtin_provider or profile_exists)
                else []
            )
            if model_runtime is not None and model_runtime.get_registered_provider_config(provider) is not None:
                self.models_source = "extension"
            elif model_runtime is not None:
                if runtime_provider is None:
                    self.models_source = "unavailable"
                elif builtin_provider:
                    self.models_source = resolve_models_source(provider)
                else:
                    declared_provider = model_runtime.provider_payload(provider)
                    self.models_source = declared_provider["models_source"] if declared_provider else "unavailable"
            elif builtin_provider or profile_exists:
                self.models_source = resolve_models_source(provider)
            else:
                self.models_source = "unavailable"
            self.config = replace(scoped_config, llm=replace(
                scoped_config.llm,
                provider=provider,
                model=self.selected_model,
                reasoning_effort=task_selection.get("reasoning_effort", scoped_config.llm.reasoning_effort),
            ))
            return
        if conversation is not None:
            # Older tasks without a saved choice follow project defaults;
            # another visible task's session override does not belong to them.
            prefer_config = True
        current_provider = str(self.provider or "").strip()
        extension_provider_active = bool(
            model_runtime is not None
            and model_runtime.get_registered_provider_config(current_provider)
            is not None
        )
        if (
            not prefer_config
            and model_runtime is not None
            and (
                bool(self._provider_override_active)
                or extension_provider_active
            )
        ):
            provider = current_provider
            models = list(model_runtime.get_models(provider))
            available_models = [model.id for model in models]
            selected_model = str(self.selected_model or "").strip()
            if model_runtime.provider_payload(provider) and (
                not selected_model or selected_model in available_models
            ):
                self.config = scoped_config
                self.available_models = available_models
                if not selected_model:
                    self.selected_model = ""
                self.models_source = (
                    "extension"
                    if model_runtime.get_registered_provider_config(provider)
                    is not None
                    else resolve_models_source(provider)
                )
                return

        selection = refresh_llm_selection_state(
            previous_provider=str(self.provider or ""),
            selected_model=str(self.selected_model or ""),
            model_override_active=bool(self._model_override_active),
            prefer_config=prefer_config,
            provider_resolver=resolve_provider,
            models_resolver=resolve_models,
            config_loader=lambda: scoped_config,
        )
        self.config = selection.config
        self.provider = selection.provider
        self.available_models = ([item.id for item in model_runtime.get_models(self.provider)]
            if model_runtime is not None else selection.available_models)
        self.selected_model = selection.selected_model
        self._model_override_active = selection.model_override_active
        self._provider_override_active = False
        self.models_source = resolve_models_source(self.provider)

    def reset_model_selection_overrides(self) -> None:
        self._model_override_active = False
        self._provider_override_active = False

    async def _run_cwd_changed_hook(self, *, old_cwd: str, new_cwd: str) -> None:
        from backend.hooks.runtime import run_cwd_changed_hook
        from backend.hooks.manager import load_hook_manager_for_workspace, register_hook_manager_for_session

        scope_id = self.active_conversation_id or self.session_id
        scope_kind = "conversation" if self.active_conversation_id else "session"
        manager = await asyncio.to_thread(
            load_hook_manager_for_workspace,
            Path(new_cwd) if new_cwd else None,
            session_id=scope_id,
            owner_session_id=self.session_id,
        )
        register_hook_manager_for_session(
            scope_id,
            manager,
            owner_session_id=self.session_id,
            scope_kind=scope_kind,
        )
        await run_cwd_changed_hook(old_cwd=old_cwd, new_cwd=new_cwd, hook_manager=manager)

    # ── LLM model selection ──────────────────────────────

    async def update_turn_model_settings(self, conversation_id: str, turn_id: str, *, model: str | None = None,
                                         effort: str | None = None, service_tier: Any = _UNSET_SETTING) -> bool:
        from backend.agent.model_activation import ModelActivationRejected, ModelActivationTargetUnavailable
        from backend.config import load_config
        from backend.llm.model_request_policy import resolve_model_request_policy
        from backend.llm.model_selection import default_model_thinking_level, model_thinking_levels
        from backend.ws.agent_runner import _apply_thinking_level, _config_with_runtime_model_budget, _get_or_create_session_llm, _lease_session_llm_for_task

        normalized_tier: str | None = None
        if service_tier is not _UNSET_SETTING:
            normalized_tier = normalize_service_tier_value(service_tier)
        original_task = self.run_manager.running_task_for(conversation_id)
        owner = self.run_manager.context_for(conversation_id)
        state = owner.model_activation if owner is not None else None
        if original_task is None or state is None or state.turn_id != turn_id:
            return False
        async with state.updates:
            try:
                ticket = state.capture()
            except ModelActivationTargetUnavailable:
                # A registered task may have ended before the manager cleans
                # it up. Validate against that owner's captured catalog when
                # available, without writing the next turn's selection.
                if normalized_tier:
                    current = getattr(owner, "model_execution", None)
                    selected = model or getattr(current, "model", None)
                    definition = current.model_info if current is not None and selected == current.model else None
                    self._validate_service_tier(normalized_tier, conversation_id=conversation_id,
                        model=selected, definition=definition)
                return False
            try:
                if not state.admitted.config.feature_flags.enabled("step_model_switching"):
                    raise ModelActivationRejected("turn settings updates require the step_model_switching feature")
                current = ticket.current
                provider, selected_model = current.provider, model or current.model
                runtime = current.model_runtime
                if runtime is not None:
                    await runtime.refresh_oauth_credentials(provider)
                    await runtime.refresh_provider_auth(provider)
                definition = (current.model_info if selected_model == current.model
                    else runtime.get_model(provider, selected_model) if runtime is not None else None)
                if definition is None:
                    raise ModelActivationRejected(f"The requested model '{selected_model}' is unavailable for this turn")
                if normalized_tier is not None:
                    normalized_tier = self._validate_service_tier(normalized_tier,
                        model=selected_model, definition=definition)
                levels = model_thinking_levels(definition)
                if effort is not None and effort not in levels:
                    raise ModelActivationRejected(f"Reasoning effort '{effort}' is not supported for '{selected_model}'")
                selected_effort = effort if effort is not None else current.thinking_level
                if selected_effort not in levels:
                    selected_effort = default_model_thinking_level(definition, levels) or "off"
                config = _config_with_runtime_model_budget(replace(current.config,
                    llm=replace(current.config.llm, model=selected_model, reasoning_effort=selected_effort)),
                    model_runtime=runtime, provider=provider, model=selected_model)
                if normalized_tier is not None:
                    policy = resolve_model_request_policy(
                        config,
                        model=selected_model,
                        definition=definition,
                        root_service_tier=normalized_tier or None,
                    )
                    config = replace(config, model_request_policy=policy)
                adapter = _get_or_create_session_llm(self, config=config, provider=provider,
                    model=selected_model, model_runtime=runtime, conversation_id=conversation_id)
                if config.model_request_policy is not None and hasattr(adapter, "apply_model_request_policy"):
                    adapter.apply_model_request_policy(config.model_request_policy)
                effective = _apply_thinking_level(adapter, definition, selected_effort)
                config = replace(config, llm=replace(config.llm, reasoning_effort=effective))
                destination = ModelExecutionSnapshot(config=config, llm=adapter, provider=provider, model=selected_model,
                    thinking_level=effective, model_runtime=runtime, available_models=current.available_models,
                    models_source=current.models_source, model_info=definition)
                workspace = owner.context_builder._tool_execution_context.workspace_root
                live_config = load_config(cwd=workspace, resolve_credentials=False)
                state.commit(ticket, destination, live_config=live_config, is_current=lambda:
                    self.run_manager.running_task_for(conversation_id) is original_task
                    and self.run_manager.context_for(conversation_id) is owner)
                _lease_session_llm_for_task(self, adapter, state.task)
                return True
            except ModelActivationTargetUnavailable:
                return False

    def _validate_service_tier(self, normalized_tier: str, *, conversation_id: str | None = None,
                              model: str | None = None, definition: Any = None) -> str:
        from backend.llm.model_request_policy import source_model_request_capabilities

        if not normalized_tier:
            return ""
        if definition is None:
            owner_id = str(conversation_id or self.active_conversation_id or "").strip()
            conversation = self.conversation_repo.get_conversation_summary(owner_id) if owner_id else None
            selection = conversation.model_selection if conversation is not None else {}
            selected_model = model or selection.get("model") or self.selected_model
            provider = selection.get("provider") or self.provider
            runtime = self._model_runtime_for_conversation(owner_id)
            definition = runtime.get_model(provider, selected_model) if runtime is not None else None
        selected_model = model or (definition.id if definition is not None else self.selected_model)
        supported = (source_model_request_capabilities(selected_model, definition)["service_tiers"]
            if definition is not None else [])
        if normalized_tier not in {item["id"] for item in supported or [] if isinstance(item, dict) and item.get("id")}:
            raise ValueError(f"Service tier '{normalized_tier}' is not supported for '{selected_model}'")
        return normalized_tier

    def _apply_persisted_service_tier(self, conversation_id: str | None, normalized_tier: str) -> None:
        owner_id = str(conversation_id or self.active_conversation_id or "").strip()
        if owner_id and self.conversation_repo.get_conversation_summary(owner_id) is not None:
            self.conversation_repo.update_model_selection(owner_id, service_tier=normalized_tier)
        elif not owner_id:
            self._service_tier_override = normalized_tier

    async def set_service_tier(self, service_tier: Any, *, conversation_id: str | None = None) -> str:
        normalized = normalize_service_tier_value(service_tier)
        owner_id = str(conversation_id or self.active_conversation_id or "").strip()
        normalized = self._validate_service_tier(normalized, conversation_id=owner_id or None)
        self._apply_persisted_service_tier(owner_id or None, normalized)
        if owner_id:
            owner = self.run_manager.context_for(owner_id)
            state = owner.model_activation if owner is not None else None
            if state is not None and state.turn_id:
                try:
                    await self.update_turn_model_settings(owner_id, state.turn_id, service_tier=normalized)
                except ValueError:
                    pass
        return normalized

    def set_personality(self, personality: Any, *, conversation_id: str | None = None) -> str:
        normalized = normalize_personality_value(personality)
        self._personality_override = normalized
        owner_id = str(conversation_id or self.active_conversation_id or "").strip()
        if owner_id and self.conversation_repo.get_conversation_summary(owner_id) is not None:
            self.conversation_repo.update_model_selection(owner_id, personality=normalized)
        return normalized

    async def _set_selected_provider_model(
        self,
        provider: str,
        model: str,
        *,
        manual_override: bool,
        model_runtime: Any | None = None,
        emit_unavailable: bool = True,
        conversation_id: str | None = None,
        reasoning_effort: str | None = None,
        selection_mode: str = "model",
        config_override: Any | None = None,
    ) -> bool:
        from backend.config import load_config
        from backend.ws.agent_runner import (
            _resolver_accepts_positional_arguments,
            _runtime_get_provider,
        )

        normalized_provider = str(provider or "").strip()
        normalized_model = str(model or "").strip()
        if not normalized_provider or not normalized_model:
            return False
        owner_id = conversation_id or self.active_conversation_id
        conversation = (
            await to_thread_cancel_safe(self.conversation_repo.get_conversation_summary, owner_id)
            if owner_id
            else None
        )
        workspace_root = self.session_lifecycle.workspace_root_for_conversation(conversation)
        if owner_id and conversation is None:
            raise ValueError("The conversation selected for this model change no longer exists")
        # Source desktop updates thread/settings/update for model/effort.
        # A preference selected while busy belongs to the next turn.
        scoped_config = config_override or load_config(cwd=workspace_root, resolve_credentials=False)
        scoped_settings = (
            scoped_config.config_layer_stack.effective_config()
            if scoped_config.config_layer_stack is not None
            else None
        )
        provider_resolver = self._resolve_llm_provider
        models_resolver = self._resolve_available_models
        models_source_resolver = self._resolve_models_source

        def resolve_provider() -> str:
            if _resolver_accepts_positional_arguments(provider_resolver, scoped_settings):
                return provider_resolver(scoped_settings)
            return provider_resolver()

        def resolve_models(provider: str) -> Any:
            if _resolver_accepts_positional_arguments(
                models_resolver,
                provider,
                scoped_settings,
            ):
                return models_resolver(provider, scoped_settings)
            return models_resolver(provider)

        def resolve_models_source(provider: str) -> str:
            if _resolver_accepts_positional_arguments(
                models_source_resolver,
                provider,
                scoped_settings,
            ):
                return str(models_source_resolver(provider, scoped_settings))
            return str(models_source_resolver(provider))
        if model_runtime is None:
            model_runtime = self._model_runtime_for_conversation(owner_id)
        if model_runtime is None and owner_id:
            # thread/settings/update belongs to the requested thread even when
            # it is a side chat that has never submitted a turn. Reuse its normal
            # lifecycle owner before validating against the provider catalog.
            ensure_commands = getattr(self, "_ensure_extension_commands_for_conversation", None)
            if callable(ensure_commands):
                await ensure_commands(owner_id, bind_command_context=False)
                model_runtime = self._model_runtime_for_conversation(owner_id)
                refresh = getattr(self, "_extension_runtime_states", {}).get(owner_id, {}).get("model_refresh_task")
                if isinstance(refresh, asyncio.Task) and refresh is not asyncio.current_task():
                    await asyncio.shield(refresh)
        selected_runtime_model = None
        if model_runtime is not None:
            if config_override is not None:
                model_runtime.refresh(settings_snapshot=scoped_settings)
            runtime_models = model_runtime.get_models(normalized_provider)
            available_models = [item.id for item in runtime_models]
            selected_runtime_model = model_runtime.get_model(
                normalized_provider,
                normalized_model,
            )
        else:
            available_models = list(resolve_models(normalized_provider))
        if (
            model_runtime is not None
            and selected_runtime_model is None
        ) or (
            model_runtime is None
            and available_models
            and normalized_model not in available_models
        ):
            if not emit_unavailable:
                return False
            from backend.services.llm_config_service import model_unavailable_event
            from backend.ws.command_results import emit_command_error

            await emit_command_error(
                self,
                "model.set",
                model_unavailable_event(normalized_model, available_models),
            )
            self.refresh_llm_selection()
            return False
        from backend.agent.model_execution import ModelExecutionSnapshot
        from backend.llm.model_selection import clamp_model_thinking_level, default_model_thinking_level, model_thinking_levels
        from backend.ws.agent_runner import _config_with_runtime_model_budget

        effort = reasoning_effort
        if effort is None:
            effort = (conversation.model_selection.get("reasoning_effort", scoped_config.llm.reasoning_effort)
                      if conversation is not None else scoped_config.llm.reasoning_effort)
        config = _config_with_runtime_model_budget(
            replace(scoped_config, llm=replace(scoped_config.llm, provider=normalized_provider,
                model=normalized_model, reasoning_effort=effort)),
            model_runtime=model_runtime, provider=normalized_provider, model=normalized_model,
        )
        if selected_runtime_model is not None:
            provider_metadata = model_runtime.provider_payload(normalized_provider, normalized_model)
            supported = model_thinking_levels(selected_runtime_model,
                configured_reasoning_effort=provider_metadata["configured_reasoning_effort"])
        else:
            from backend.llm.capabilities import capabilities_from_settings

            supported = capabilities_from_settings(config.llm,
                provider=normalized_provider).reasoning_effort_levels or ("off",)
        if reasoning_effort is not None and reasoning_effort not in supported:
            raise ValueError(f"Reasoning effort '{reasoning_effort}' is not supported for '{normalized_provider}/{normalized_model}'. Supported: {', '.join(supported) or 'none'}.")
        if reasoning_effort is None and effort not in supported:
            effort = default_model_thinking_level(selected_runtime_model or config.llm, supported) or "off"
        effective = clamp_model_thinking_level(effort, supported) or "off"
        config = replace(config, llm=replace(config.llm, reasoning_effort=effective))
        if model_runtime is not None and model_runtime.get_registered_provider_config(normalized_provider) is not None:
            models_source = "extension"
        elif normalized_provider not in {"openai", "anthropic", "custom"} and model_runtime is not None:
            declared_provider = model_runtime.provider_payload(normalized_provider)
            models_source = str(declared_provider.get("models_source") or "settings") if declared_provider else "unavailable"
        else:
            models_source = resolve_models_source(normalized_provider)
        if conversation is not None and manual_override:
            await to_thread_cancel_safe(
                self.conversation_repo.update_model_selection,
                conversation.id,
                provider=normalized_provider,
                model=normalized_model,
                reasoning_effort=effective,
                selection_mode=selection_mode,
            )
        if owner_id == self.active_conversation_id:
            self.config = config
            self.provider = normalized_provider
            self.available_models = available_models
            self.selected_model = normalized_model
            self.models_source = models_source
            self._model_override_active = manual_override
            self._provider_override_active = bool(manual_override and normalized_provider != resolve_provider())
        return True

    async def set_selected_model(self, model: str, *, manual_override: bool,
                                 conversation_id: str | None = None, reasoning_effort: str | None = None,
                                 selection_mode: str = "model") -> bool:
        from backend.config import load_config

        owner_id = conversation_id or self.active_conversation_id
        scoped_config = None
        if owner_id == self.active_conversation_id:
            self.refresh_llm_selection()
            provider, current_model = self.provider, self.selected_model
        else:
            conversation = await to_thread_cancel_safe(self.conversation_repo.get_conversation_summary, owner_id)
            if conversation is None:
                raise ValueError("The conversation selected for this model change no longer exists")
            scoped_config = load_config(cwd=self.session_lifecycle.workspace_root_for_conversation(conversation),
                                 resolve_credentials=False)
            provider = conversation.model_selection.get("provider", scoped_config.llm.provider)
            current_model = conversation.model_selection.get("model", scoped_config.llm.model)
        return await self._set_selected_provider_model(
            provider, model or current_model, manual_override=manual_override,
            conversation_id=owner_id, reasoning_effort=reasoning_effort,
            selection_mode=selection_mode,
            config_override=scoped_config,
        )

    def default_model_selection(self, conversation_id: str | None = None, *, config_snapshot=None) -> tuple[Any, dict[str, str] | None]:
        """Resolve the project's configured model and effort as one selection."""
        from backend.config import get_active_provider_id, get_provider_profile_settings, load_config
        from backend.llm.capabilities import capabilities_from_settings
        from backend.llm.model_selection import default_model_thinking_level, model_thinking_levels
        from backend.ws.agent_runner import _runtime_get_provider

        owner_id = conversation_id or self.active_conversation_id
        conversation = self.conversation_repo.get_conversation_summary(owner_id) if owner_id else None
        workspace_root = self.session_lifecycle.workspace_root_for_conversation(conversation)
        config = config_snapshot if config_snapshot is not None else load_config(cwd=workspace_root, resolve_credentials=False)
        scoped_settings = (
            config.config_layer_stack.effective_config()
            if config.config_layer_stack is not None
            else None
        )
        runtime = self._model_runtime_for_conversation(owner_id)
        provider, model = config.llm.provider, config.llm.model
        if isinstance(scoped_settings, dict):
            active_id = get_active_provider_id(scoped_settings)
            if active_id and active_id != config.llm.provider:
                profile = get_provider_profile_settings(
                    active_id,
                    scoped_settings,
                    resolve_credentials=False,
                )
                if profile is not None and (runtime is None or _runtime_get_provider(runtime, active_id) is not None):
                    provider = active_id
                    model = str(profile.get("model") or model).strip()
        if not model:
            return config, None
        definition = runtime.get_model(provider, model) if runtime is not None else None
        if runtime is not None and definition is None:
            return config, None
        supported = (model_thinking_levels(definition, configured_reasoning_effort=config.llm.reasoning_effort)
            if definition is not None else capabilities_from_settings(config.llm, provider=provider).reasoning_effort_levels or ("off",))
        effort = config.llm.reasoning_effort
        if effort not in supported:
            effort = default_model_thinking_level(definition or config.llm, supported) or "off"
        return config, {"provider": provider, "model": model, "reasoning_effort": effort,
            "conversation_id": owner_id or "", "working_directory": str(workspace_root or "")}

    async def restore_default_model_selection(self, conversation_id: str | None = None) -> bool:
        config, selection = self.default_model_selection(conversation_id)
        if selection is None:
            raise ValueError("The project's configured default model is unavailable")
        return await self._set_selected_provider_model(selection["provider"], selection["model"],
            manual_override=bool(conversation_id or self.active_conversation_id),
            conversation_id=conversation_id, reasoning_effort=selection["reasoning_effort"],
            selection_mode="default", config_override=config)

    async def send_llm_state(self, *, force: bool = False, conversation_id: str | None = None) -> None:
        """Publish the effective model projection once for each state change.

        A freshly published extension generation emits a ModelRuntime change as
        part of its normal startup.  That projection can race the first user
        turn even when provider, model and capabilities are unchanged.  Keep
        the websocket state stream edge-triggered, while ``force`` preserves
        the mandatory initial snapshot for every newly attached connection.
        """
        if conversation_id and conversation_id != self.active_conversation_id:
            # The native thread/settings/update response is scoped to the
            # requested thread. Publishing a hidden owner's choice must not
            # replace the visible thread's config or its deduplication snapshot.
            payload = self._llm_selection_payload(conversation_id=conversation_id)
            await self.send_payload(payload, log_context="llm.model.updated")
            return
        self.refresh_llm_selection()
        model_runtime = self._model_runtime_for_conversation(self.active_conversation_id)
        payload = self._llm_selection_payload()
        previous_payload = self._last_llm_state_payload
        if not force and previous_payload == payload:
            return

        # Record before the awaited websocket write. Concurrent runtime
        # notifications then observe the in-flight projection and cannot append
        # an identical state event behind a user turn. Roll it back if sending
        # fails so the next genuine state synchronization can retry.
        self._last_llm_state_payload = dict(payload)
        sent = await self.send_payload(payload, log_context="llm.model.updated")
        if not sent and self._last_llm_state_payload == payload:
            self._last_llm_state_payload = previous_payload
        if sent:
            await self._report_model_catalog_error(model_runtime)

    def _llm_selection_payload(self, *, config_snapshot=None, conversation_id: str | None = None) -> dict[str, Any]:
        """Project the selected catalog/config contract without binding a client."""
        from backend.llm.model_selection import default_model_thinking_level, model_thinking_levels
        from backend.llm.model_request_policy import configured_service_tier, source_model_request_capabilities
        from backend.services.llm_config_service import llm_model_updated_payload

        owner_id = conversation_id or self.active_conversation_id
        conversation = self.conversation_repo.get_conversation_summary(owner_id) if owner_id else None
        hidden_owner = bool(conversation_id and conversation_id != self.active_conversation_id)
        workspace_root = (self.session_lifecycle.workspace_root_for_conversation(conversation)
            if hidden_owner else self.session_lifecycle.workspace_root_for_conversation())
        model_runtime = self._model_runtime_for_conversation(owner_id)
        config, provider, selected_model = self.config, self.provider, self.selected_model
        available_models, models_source = self.available_models, self.models_source
        if hidden_owner:
            from backend.config import get_available_models, get_models_source, load_config

            if conversation is None:
                raise ValueError("The conversation selected for this model projection no longer exists")
            config = config_snapshot or load_config(cwd=workspace_root, resolve_credentials=False)
            selection = conversation.model_selection or {}
            provider = selection.get("provider", config.llm.provider)
            selected_model = selection.get("model", config.llm.model)
            config = replace(config, llm=replace(config.llm, provider=provider, model=selected_model,
                reasoning_effort=selection.get("reasoning_effort", config.llm.reasoning_effort)))
            settings = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else None
            available_models = ([item.id for item in model_runtime.get_models(provider)]
                if model_runtime is not None else get_available_models(provider, settings))
            declared = model_runtime.provider_payload(provider) if model_runtime is not None else None
            models_source = ("extension" if model_runtime is not None and model_runtime.get_registered_provider_config(provider) is not None
                else declared["models_source"] if declared else get_models_source(provider, settings))
        provider_metadata = (
            model_runtime.provider_payload(provider, selected_model)
            if model_runtime is not None
            else None
        )
        settings_data = (
            config.config_layer_stack.effective_config()
            if config.config_layer_stack is not None
            else None
        )
        available_model_options = []
        selected_catalog = {"service_tiers": [], "default_service_tier": None}
        resolved_reasoning_effort = None
        if model_runtime is not None:
            for definition in model_runtime.get_models(provider):
                levels = model_thinking_levels(definition, configured_reasoning_effort=config.llm.reasoning_effort)
                default_effort = default_model_thinking_level(definition, levels) or "off"
                capability = source_model_request_capabilities(definition.id, definition)
                catalog = {"service_tiers": deepcopy(capability.get("service_tiers") or []),
                    "default_service_tier": capability.get("default_service_tier")}
                available_model_options.append({"model": definition.id,
                    "reasoning_effort_levels": list(levels),
                    "default_reasoning_effort": default_effort, **catalog})
                if definition.id == selected_model:
                    selected_catalog = deepcopy(catalog)
                    configured_effort = config.llm.reasoning_effort
                    resolved_reasoning_effort = configured_effort if configured_effort in levels else default_effort
        payload = llm_model_updated_payload(
            provider=provider,
            selected_model=selected_model,
            available_models=available_models,
            workspace_root=workspace_root,
            models_source=models_source,
            provider_metadata=provider_metadata,
            settings_data=settings_data,
            configured_reasoning_effort=config.llm.reasoning_effort,
            resolved_reasoning_effort=resolved_reasoning_effort,
        )
        payload["conversation_id"] = owner_id
        payload["available_model_options"] = available_model_options
        payload.update(selected_catalog)
        _, payload["default_model_selection"] = self.default_model_selection(owner_id, config_snapshot=config_snapshot)
        payload["model_selection_mode"] = (conversation.model_selection.get("selection_mode", "model")
            if conversation is not None and conversation.model_selection else "model" if self._model_override_active and not hidden_owner else "default")
        effective_cfg = settings_data if isinstance(settings_data, dict) else {}
        selected_tier = (
            conversation.model_selection.get("service_tier")
            if conversation is not None and "service_tier" in conversation.model_selection
            else None if hidden_owner else getattr(self, "_service_tier_override", None)
        )
        if selected_tier is None:
            selected_tier = configured_service_tier(effective_cfg.get("service_tier"), selected_catalog["service_tiers"])
        selected_tier = str(selected_tier or "").strip()
        payload["service_tier"] = selected_tier if selected_tier in {
            item["id"] for item in selected_catalog["service_tiers"] if isinstance(item, dict) and item.get("id")
        } else ""
        selected_personality = (
            conversation.model_selection.get("personality")
            if conversation is not None and "personality" in conversation.model_selection
            else None if hidden_owner else getattr(self, "_personality_override", None)
        )
        payload["personality"] = "" if selected_personality == "default" else str(selected_personality or "").strip().lower()
        return payload

    async def _report_model_catalog_error(self, model_runtime: Any) -> None:
        """Surface the catalog's own load/parse/refresh failures to the user.

        The runtime already accumulates structured reasons (models.json parse
        errors, per-provider composition failures, availability refresh
        failures). Without this the catalog just arrives empty and the user is
        given a model list with no explanation.
        """
        if model_runtime is None:
            return
        catalog_error = str(model_runtime.get_error() or "").strip()
        if catalog_error == self._last_model_catalog_error:
            return
        self._last_model_catalog_error = catalog_error
        if not catalog_error:
            return
        from backend.ws.command_results import emit_command_error

        await emit_command_error(
            self,
            "llm.models",
            catalog_error,
            data={"provider": self.provider, "models_source": self.models_source},
        )

    # ── Workspace utilities ──────────────────────────────

    async def create_isolated_conversation_worktree(
        self,
        conversation: Any,
        *,
        base_branch: str | None = None,
        include_uncommitted: bool = False,
        environment_name: str | None = None,
    ) -> Any | None:
        return await self.session_lifecycle.create_isolated_conversation_worktree(
            conversation,
            base_branch=base_branch,
            include_uncommitted=include_uncommitted,
            environment_name=environment_name,
        )

    async def switch_workspace_for_conversation(
        self,
        conversation: Any,
        *,
        announce: bool,
        wait_for_initialize: bool = False,
        error_command: str | None = "workspace.activate",
    ) -> bool:
        activated = await self.session_lifecycle.switch_workspace_for_conversation(
            conversation,
            announce=announce,
            wait_for_initialize=wait_for_initialize,
            error_command=error_command,
        )
        if activated and self.session_lifecycle.foreground_navigation_is_current():
            self.session_lifecycle.record_workspace_activation(str(conversation.id), True)
        return activated

    async def activate_workspace_path(
        self,
        path_str: str,
        *,
        announce: bool = False,
        wait_for_initialize: bool = False,
        error_command: str | None = "workspace.activate",
        conversation_id: str | None = None,
        project_root: str = "",
    ) -> bool:
        return await self.session_lifecycle.activate_workspace_path(
            path_str,
            announce=announce,
            wait_for_initialize=wait_for_initialize,
            error_command=error_command,
            conversation_id=conversation_id,
            project_root=project_root,
        )



    def git_branch_for(self, path: Path) -> str:
        from backend.services.workspace_service import git_branch_for

        return git_branch_for(path)

    def main_worktree_root(self, path: Path) -> Path:
        from backend.services.workspace_service import main_worktree_root

        return main_worktree_root(path)

    def is_path_within(self, path: Path, parent: Path) -> bool:
        from backend.services.workspace_service import is_path_within

        return is_path_within(path, parent)

    def resolve_workspace_cwd(self, cwd: str | None = None) -> Path:
        from backend.services.workspace_service import resolve_workspace_cwd

        return resolve_workspace_cwd(self.session_lifecycle.current_workspace_root(), cwd)

    def resolve_requested_workspace(self, requested_workspace: str | None = None) -> Path:
        from backend.services.workspace_service import resolve_requested_workspace

        return resolve_requested_workspace(
            self.session_lifecycle.current_workspace_root(), requested_workspace
        )

    def validate_git_relative_path(self, path: str) -> str:
        from backend.services.workspace_service import validate_git_relative_path

        return validate_git_relative_path(path)

    def worktree_has_local_changes(self, path: Path) -> bool:
        from backend.services.workspace_service import worktree_has_local_changes

        return worktree_has_local_changes(path)
