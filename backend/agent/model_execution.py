"""Resolved model choices captured by one provider step and its tool calls."""
from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

from backend.config import AppConfig
from backend.feature_flags import FeatureFlags, normalize_code_mode_features
from backend.llm.capabilities import capabilities_for_adapter

if TYPE_CHECKING:
    from backend.llm.base import LLMAdapter
    from backend.llm.model_runtime import ModelRuntime
    from backend.llm.provider_contracts import ModelDefinition


def capture_model_config(config: AppConfig) -> AppConfig:
    flags = dict(config.feature_flags.flags)
    if config.agent.code_mode_only is not None:
        # This bool is an actual host API input, not the default of a loaded
        # source config. Capture it once into the existing feature snapshot.
        flags.update(code_mode=True, code_mode_only=config.agent.code_mode_only)
    requirements = config.config_layer_stack.requirements if config.config_layer_stack is not None else None
    flags = normalize_code_mode_features(flags, requirements=requirements)
    return replace(config, agent=replace(config.agent, code_mode_only=None), permissions=deepcopy(config.permissions),
        feature_flags=FeatureFlags(flags), config_layer_stack=deepcopy(config.config_layer_stack),
        model_request_policy=deepcopy(config.model_request_policy))


@dataclass(frozen=True, slots=True)
class ModelExecutionSnapshot:
    config: AppConfig
    llm: LLMAdapter
    provider: str
    model: str
    thinking_level: str = "off"
    model_runtime: ModelRuntime | None = None
    available_models: tuple[str, ...] = ()
    models_source: str = ""
    model_info: ModelDefinition | None = None
    # Model definitions captured at the TurnContext boundary. Continued
    # iterations must use this immutable catalog instead of querying a
    # retired or newly-published runtime generation.
    available_model_definitions: tuple[ModelDefinition, ...] | None = None
    # The app-server publishes the review route and selected model together.
    # This diagnostic flag never participates in granting tool permissions.
    responses_auto_review_enabled: bool | None = None

    def __post_init__(self) -> None:
        # Capture the mutable host configuration once. Frozen model/budget
        # values and process-local adapters/strategies keep their identity.
        object.__setattr__(self, "config", capture_model_config(self.config))

    @classmethod
    def capture(cls, config: AppConfig, llm: LLMAdapter) -> ModelExecutionSnapshot:
        """Adapt an SDK-supplied model once, at the host boundary."""
        capabilities = capabilities_for_adapter(llm)
        provider = capabilities.provider if capabilities.provider != "unknown" else config.llm.provider
        model = capabilities.model or config.llm.model
        spec = getattr(llm, "provider_adapter_spec", None)
        model_info = getattr(spec, "model", None) if spec is not None else None
        model_runtime = getattr(llm, "_model_runtime", None)
        available_model_definitions: tuple[ModelDefinition, ...] = ()
        # Capture the provider catalog once at the TurnContext boundary. The
        # runtime keeps an unguarded published snapshot for this purpose;
        # querying get_models here would re-read a retired or newly-published
        # generation while rebuilding a request-scoped adapter.
        snapshot_getter = getattr(model_runtime, "get_available_snapshot", None)
        if callable(snapshot_getter) and provider:
            published = tuple(snapshot_getter())
            available_model_definitions = tuple(item for item in published if item.provider == provider)
            # A captured adapter spec pins the original model contract. If a
            # later runtime refresh replaced that object, keep only the pinned
            # definition instead of adopting the new catalog.
            if model_info is not None and not any(item is model_info for item in available_model_definitions):
                available_model_definitions = (model_info,)
        elif model_runtime is not None and getattr(model_runtime, "active", True):
            get_models = getattr(model_runtime, "get_models", None)
            if callable(get_models) and provider:
                available_model_definitions = tuple(get_models(provider))
        if model_info is None and model_runtime is not None and callable(getattr(model_runtime, "get_model", None)):
            if provider and model:
                if available_model_definitions:
                    model_info = next((item for item in available_model_definitions if item.id == model), None)
                elif getattr(model_runtime, "active", True):
                    model_info = model_runtime.get_model(provider, model)
        thinking_fn = getattr(llm, "current_reasoning_effort", None)
        thinking_level = (
            (thinking_fn() if callable(thinking_fn) else None)
            or capabilities.effective_reasoning_effort
            or config.llm.reasoning_effort
            or "off"
        )
        return cls(
            config=config,
            llm=llm,
            provider=provider,
            model=model,
            thinking_level=thinking_level,
            model_runtime=model_runtime,
            available_models=tuple(item.id for item in (available_model_definitions or ())),
            available_model_definitions=available_model_definitions,
            model_info=model_info,
        )


async def refresh_request_auth(tool_context, context_builder, budget_runtime) -> bool:
    """Replace rejected request credentials while retaining its model choice."""
    from backend.agent.loop_preflight import await_preflight

    owner = tool_context.run_context
    snapshot = tool_context.model_execution
    refreshed = await await_preflight(
        owner.refresh_model_auth(snapshot, True, owner.model_owner_task),
        deadline=budget_runtime.active_phase_deadline(), cancel_event=tool_context.cancel_event,
        run_context=owner, llm=snapshot.llm,
    )
    if refreshed is snapshot:
        return False
    if owner.model_execution is snapshot:
        owner.model_execution = refreshed
    owner.active_model_execution = refreshed
    tool_context.model_execution = refreshed
    tool_context.llm = refreshed.llm
    context_builder.bind_llm(refreshed.llm)
    return True


def provider_auth_refresh_allowed(tool_context, stream_state) -> bool:
    """Auth replay is limited to a selected request with no visible effects."""
    owner = tool_context.run_context
    return (
        not stream_state.saw_visible_output
        and not stream_state.saw_provider_activity
        and not stream_state.committed_tool_ids
        and not stream_state.has_non_text_result
        and callable(owner.refresh_model_auth)
        and tool_context.model_execution is not None
    )
