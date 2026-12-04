"""Vertex routing, static model capabilities and command authentication."""
from __future__ import annotations

from dataclasses import replace
from contextlib import asynccontextmanager
from copy import deepcopy
import json
import os
from pathlib import Path
import shutil

from backend.llm.command_auth import CommandBearerAuth, command_auth_config


GCP_MODELS = ("gpt-6.1-sol", "gpt-6-astra", "gpt-6-luna")


def default_adc_credentials_path() -> Path:
    if os.name == "nt":
        appdata = os.getenv("APPDATA", "").strip()
        base = Path(appdata) if appdata else Path.home() / "AppData" / "Roaming"
        return base / "gcloud" / "application_default_credentials.json"
    return Path.home() / ".config" / "gcloud" / "application_default_credentials.json"


def _validate_credential_file(path: Path) -> bool:
    try:
        if not path.is_file():
            return False
        raw = json.loads(path.read_text(encoding="utf-8"))
        return isinstance(raw, dict) and bool(str(raw.get("type") or "").strip())
    except (OSError, ValueError, json.JSONDecodeError):
        return False


def discover_gcp(credentials_path: str | None = None) -> dict:
    """Read-only probe for local gcloud CLI and ADC availability without leaking secrets."""
    gcloud_cmd = "gcloud.cmd" if os.name == "nt" else "gcloud"
    gcloud_available = shutil.which(gcloud_cmd) is not None
    env_project = os.getenv("GOOGLE_CLOUD_PROJECT", "").strip()
    env_location = os.getenv("GOOGLE_CLOUD_LOCATION", "").strip()
    explicit_path = str(credentials_path or "").strip()
    env_cred_path = os.getenv("GOOGLE_APPLICATION_CREDENTIALS", "").strip()
    default_path = default_adc_credentials_path()

    selected_path = ""
    if explicit_path:
        selected_path = str(Path(explicit_path).expanduser())
    elif env_cred_path:
        selected_path = str(Path(env_cred_path).expanduser())
    elif default_path.exists():
        selected_path = str(default_path)

    credential_file_valid = bool(selected_path) and _validate_credential_file(Path(selected_path))
    adc_configured = credential_file_valid

    if adc_configured:
        diagnostic_code = "ready"
    elif selected_path and not credential_file_valid:
        diagnostic_code = "invalid_credential_file"
    elif gcloud_available:
        diagnostic_code = "gcloud_available_no_adc"
    else:
        diagnostic_code = "missing_gcloud_and_adc"

    return {
        "gcloud_available": gcloud_available,
        "adc_configured": adc_configured,
        "env_project": env_project,
        "env_location": env_location,
        "credential_file_path": selected_path,
        "credential_file_valid": credential_file_valid,
        "diagnostic_code": diagnostic_code,
    }


def provider_config(settings) -> dict:
    return {**settings.get("llm", {}).get("gcp", {}), **settings.get("model_providers", {}).get("gcp", {})}


def configured(config) -> bool:
    return "base_url" in config or "project_id" in config or bool(os.getenv("GOOGLE_CLOUD_PROJECT", "").strip())


def vertex_base_url(config) -> str:
    if "base_url" in config:
        url = config["base_url"].strip()
        if not url:
            raise ValueError("model_providers.gcp.base_url must be non-empty")
        return url
    project = config.get("project_id", os.getenv("GOOGLE_CLOUD_PROJECT", "")).strip()
    location = config.get("location", os.getenv("GOOGLE_CLOUD_LOCATION", "").strip() or "global").strip()
    if not project and "project_id" not in config:
        raise ValueError("Set model_providers.gcp.project_id or GOOGLE_CLOUD_PROJECT, or configure model_providers.gcp.base_url")
    for field, env, value in (("project_id", "GOOGLE_CLOUD_PROJECT", project), ("location", "GOOGLE_CLOUD_LOCATION", location)):
        if not value or any(not (char.isascii() and (char.isalnum() or char == "-")) for char in value):
            name = f"model_providers.gcp.{field}" if field in config else env
            raise ValueError(f"{name} must be non-empty and contain only ASCII letters, digits, and hyphens")
    return f"https://aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/openai/v1"


def gcp_command_config(config, *, cwd: Path) -> dict:
    value = config.get("auth")
    if value is None:
        value = {"command": "gcloud.cmd" if os.name == "nt" else "gcloud",
            "args": ["auth", "application-default", "print-access-token"],
            "timeout_ms": 30000, "refresh_interval_ms": 3000000}
    return command_auth_config(value, cwd=cwd)


def vertex_model(model):
    return replace(model, api="openai-responses", tool_mode="direct", supports_custom_tools=False,
        responses_websocket=False, native_compaction=True, supports_hosted_web_search=False,
        default_reasoning_summary="none", extra={**model.extra, "use_responses_lite": False,
            "apply_patch_tool_type": None, "supports_reasoning_summary_parameter": False})


def base_provider(settings) -> dict:
    from backend.llm.model_runtime_definitions import _base_model

    config = provider_config(settings)
    url = vertex_base_url(config) if configured(config) else ""
    models = tuple(vertex_model(_base_model("gcp", model, api="openai-responses", base_url=url,
        max_tokens=config.get("max_tokens", 0), settings=config)) for model in GCP_MODELS)
    return {"name": "Google Cloud Vertex AI", "base_url": url, "api": "openai-responses",
        "models": models, "small_fast_model": "gpt-6-luna", "responses_reasoning_summary": "off",
        "headers": dict(config.get("headers", {})),
        "reasoning_effort": config.get("reasoning_effort", ""), "proxy_mode": config.get("proxy_mode", "inherit"),
        "gcp": config}


class GcpAuth:
    def __init__(self, config, *, cwd, network_policy=None):
        self.config = deepcopy(config)
        self.request_auth = CommandBearerAuth(gcp_command_config(config, cwd=cwd), network_policy=network_policy)

    def check(self, value):
        return {"type": "api_key", "source": "command"}

    async def resolve(self, value):
        url = vertex_base_url(self.config)
        token = await self.request_auth.token(force=value.get("force", False))
        return {"auth": {"api_key": token, "base_url": url}, "source": "command"}


def llm_settings(settings, *, cwd: Path, model_override=None):
    from backend.config_helpers import LLMSettings

    config = provider_config(settings)
    provider = base_provider(settings)
    model_id = model_override or config.get("model", settings.get("model", ""))
    model = next((model for model in provider["models"] if model.id == model_id), None)
    if model is None and model_id:
        raise ValueError(f"Unknown Vertex model '{model_id}'")
    metadata = _model_settings(model) if model is not None else {}
    return LLMSettings(**metadata, provider="gcp", api_key="", base_url=vertex_base_url(config), model=model_id,
        wire_api="responses", command_auth=gcp_command_config(config, cwd=cwd),
        small_fast_model="gpt-6-luna", reasoning_effort=config.get("reasoning_effort", ""),
        proxy_mode=config.get("proxy_mode", "inherit"), input_modalities=model.input if model else (),
        default_headers=tuple(config.get("headers", {}).items()))


def _model_settings(model):
    from backend.config_helpers import LLMSettings
    return {key: value for key, value in model.__dict__.items()
        if key in LLMSettings.__dataclass_fields__ and key not in {"provider", "base_url"}}


@asynccontextmanager
async def memory_consolidation_adapter(
    llm,
    *,
    model_override: str | None = None,
    service_tier: str | None = None,
):
    from backend.llm.anthropic_adapter import AnthropicAdapter
    from backend.llm.model_request_policy import ModelRequestPolicy, source_model_request_capabilities
    from backend.llm.openai_adapter import OpenAIAdapter

    requested_model = str(model_override or "").strip() or None
    requested_tier = str(service_tier or "").strip() or None

    def _apply_consolidation_policy(adapter, target_model: str) -> None:
        if requested_tier is None:
            return
        existing = adapter.model_request_policy()
        capability = source_model_request_capabilities(target_model)
        declared_tiers = tuple(entry["id"] for entry in capability.get("service_tiers") or () if isinstance(entry, dict) and entry.get("id"))
        if requested_tier not in {"default", "flex"} and requested_tier not in declared_tiers:
            declared_tiers = (*declared_tiers, requested_tier)
        policy = ModelRequestPolicy(
            model=target_model,
            reasoning_summary=existing.reasoning_summary,
            verbosity=existing.verbosity,
            service_tier=requested_tier,
            service_tiers=declared_tiers or existing.service_tiers,
            supports_reasoning_summary_parameter=existing.supports_reasoning_summary_parameter,
            final_output_json_schema=existing.final_output_json_schema,
            final_output_json_schema_strict=existing.final_output_json_schema_strict,
            prompt_cache_key_override=existing.prompt_cache_key_override,
        )
        adapter.apply_model_request_policy(policy, service_tier_provider=lambda tier=requested_tier: tier)

    if isinstance(llm, OpenAIAdapter):
        target_model = requested_model
        settings = llm._settings
        needs_clone = False
        if llm._settings.provider == "gcp":
            gcp_model_id = target_model or "gpt-6.1-sol"
            provider = base_provider({"model_providers": {"gcp": {"base_url": llm._settings.base_url}}})
            matched = next((m for m in provider["models"] if m.id == gcp_model_id), None)
            if matched is not None:
                settings = replace(llm._settings, **_model_settings(matched), model=matched.id, input_modalities=matched.input)
            else:
                settings = replace(llm._settings, model=gcp_model_id)
            needs_clone = True
        elif target_model and target_model != llm._settings.model:
            settings = replace(llm._settings, model=target_model)
            needs_clone = True
        elif requested_tier is not None and requested_tier != (llm.current_service_tier() or "default"):
            needs_clone = True

        if not needs_clone:
            yield llm
            return
        adapter = OpenAIAdapter(settings, request_auth=llm._provider_request_auth, network_policy=llm._application_network)
        _apply_consolidation_policy(adapter, settings.model)
        try:
            yield adapter
        finally:
            await adapter.aclose()
        return

    if isinstance(llm, AnthropicAdapter) and requested_model and requested_model != getattr(llm, "_model", ""):
        adapter = AnthropicAdapter(
            api_key=getattr(llm, "_api_key", ""),
            model=requested_model,
            small_fast_model=getattr(llm, "_small_fast_model", ""),
            base_url=getattr(llm, "_base_url", None),
            max_tokens=getattr(llm, "_max_tokens", 8_000),
            use_auth_token=bool(getattr(llm, "_use_auth_token", False)),
            default_headers=getattr(llm, "_default_headers", None),
            provider_id=getattr(llm, "_provider_id", "anthropic"),
            proxy_mode=getattr(llm, "_proxy_mode", "inherit"),
            network_policy=getattr(llm, "_application_network", None),
        )
        _apply_consolidation_policy(adapter, requested_model)
        try:
            yield adapter
        finally:
            await adapter.aclose()
        return

    yield llm
