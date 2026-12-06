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


def _resolve_credential_file_override(config) -> str | None:
    """Extract and validate an optional absolute GCP credential_file path from provider config."""
    if not isinstance(config, dict):
        return None
    raw = config["credential_file"] if "credential_file" in config else config.get("credentialFile")
    if raw is None:
        return None
    if isinstance(raw, Path):
        text = str(raw).strip()
    elif isinstance(raw, str):
        text = raw.strip()
    else:
        raise ValueError("model_providers.gcp.credential_file must be a path string")
    if not text:
        return None
    expanded = Path(text).expanduser()
    if not expanded.is_absolute():
        raise ValueError("model_providers.gcp.credential_file must be an absolute path")
    return str(expanded)


def gcp_command_config(config, *, cwd: Path) -> dict:
    value = config.get("auth")
    if value is None:
        value = {"command": "gcloud.cmd" if os.name == "nt" else "gcloud",
            "args": ["auth", "application-default", "print-access-token"],
            "timeout_ms": 30000, "refresh_interval_ms": 3000000}
    auth_cfg = command_auth_config(value, cwd=cwd)
    cred_file = _resolve_credential_file_override(config)
    if cred_file is not None:
        env = dict(auth_cfg.get("env") or {})
        env["GOOGLE_APPLICATION_CREDENTIALS"] = cred_file
        auth_cfg["env"] = env
    return auth_cfg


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
        self.request_auth = CommandBearerAuth(
            gcp_command_config(config, cwd=cwd),
            network_policy=network_policy,
            provider_id="gcp",
        )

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


def _ensure_gcp_login_allowed(config=None, *, config_layer_stack=None) -> None:
    """Enforce managed `allowed_login_methods` (1:1 with Codex gcp_setup.rs:37)."""
    if config_layer_stack is None:
        if config is not None:
            config_layer_stack = config.config_layer_stack
        else:
            from backend.config import load_config_layer_stack

            config_layer_stack = load_config_layer_stack(cwd=None)
    requirements = config_layer_stack.requirements.raw if config_layer_stack is not None else {}
    if "allowed_login_methods" not in requirements or requirements["allowed_login_methods"] is None:
        return
    methods = requirements["allowed_login_methods"]
    if isinstance(methods, (list, tuple)):
        normalized = {str(method).strip().lower() for method in methods if str(method).strip()}
        if "api" not in normalized:
            raise ValueError("Google Cloud Vertex AI login is disabled. Use ChatGPT login instead.")


class GcpSetupError(ValueError):
    """Structured setup error matching Codex `gcp_setup.rs::AuthErrorReason`."""

    def __init__(self, message: str, *, reason: str | None = None):
        super().__init__(message)
        self.reason = reason


def _validate_gcp_credential_file_strict(path_str: str, *, cwd: Path) -> Path:
    raw = str(path_str or "").strip()
    if not raw:
        raise GcpSetupError("credentialFile must be a non-empty absolute path", reason="credentialFileInvalid")
    candidate = Path(raw).expanduser()
    if not candidate.is_absolute():
        raise GcpSetupError(
            "Google Cloud credential file must be an absolute path.",
            reason="credentialFileInvalid",
        )
    if not candidate.exists() or not candidate.is_file():
        raise GcpSetupError(
            f"Cannot read the Google Cloud credential file: {candidate}",
            reason="credentialFileInvalid",
        )
    if not _validate_credential_file(candidate):
        raise GcpSetupError(
            "Expected a Google Cloud credential file containing a JSON object with a nonempty string type.",
            reason="credentialFileInvalid",
        )
    return candidate.resolve()


async def setup_gcp_provider(
    *,
    project_id: str,
    location: str | None = None,
    credential_file: str | None = None,
    cwd: Path | None = None,
    verify_auth_command: bool = False,
) -> dict:
    """Validate and persist `[model_providers.gcp]` settings (1:1 Codex `gcp_setup.rs`)."""
    from backend.application_network import reload_application_config
    from backend.async_cleanup import to_thread_cancel_safe
    from backend.config import SETTINGS_FILE, _update_settings_json, load_config, load_config_layer_stack
    from backend.hooks.runtime import raise_if_config_change_blocked, run_config_change_hook

    stack = await to_thread_cancel_safe(lambda: load_config_layer_stack(cwd=cwd))
    _ensure_gcp_login_allowed(config_layer_stack=stack)

    effective = stack.effective_config() if stack is not None else {}
    existing_gcp = provider_config(effective) if isinstance(effective, dict) else {}
    if existing_gcp.get("base_url"):
        raise GcpSetupError(
            "Google Cloud has a custom `base_url`. Clear `model_providers.gcp.base_url` before configuring a project and location."
        )

    clean_project = str(project_id or "").strip()
    clean_location = str(location or "").strip() or "global"
    candidate_cfg: dict = {
        **existing_gcp,
        "project_id": clean_project,
        "location": clean_location,
    }
    # Validate project_id & location rules via vertex_base_url (exact ASCII rules).
    resolved_url = vertex_base_url(candidate_cfg)

    resolved_cwd = (cwd or Path.cwd()).expanduser().resolve()
    clean_cred_file: str | None = None
    if credential_file is not None:
        validated_path = await to_thread_cancel_safe(
            _validate_gcp_credential_file_strict, str(credential_file), cwd=resolved_cwd
        )
        clean_cred_file = str(validated_path)
    else:
        # Clearing active user override: verify another non-user layer doesn't still force a credential_file.
        if stack is not None:
            for layer in stack.layers:
                if layer.source.kind == "user":
                    continue
                layer_gcp = provider_config(layer.config) if isinstance(layer.config, dict) else {}
                if layer_gcp.get("credential_file"):
                    raise GcpSetupError(
                        "Another configuration layer still supplies `model_providers.gcp.credential_file`; remove it there to use ADC.",
                        reason="credentialFileInvalid",
                    )

    if clean_cred_file is not None:
        candidate_cfg["credential_file"] = clean_cred_file
    else:
        candidate_cfg.pop("credential_file", None)

    if verify_auth_command:
        default_gcloud = candidate_cfg.get("auth") is None
        if default_gcloud and shutil.which("gcloud.cmd" if os.name == "nt" else "gcloud") is None:
            raise GcpSetupError(
                "Cannot find gcloud on the app-server host. Check its installation and PATH.",
                reason="gcloudNotInstalled",
            )
        auth_cfg = gcp_command_config(candidate_cfg, cwd=resolved_cwd)
        try:
            await CommandBearerAuth(auth_cfg, provider_id="gcp").token(force=True)
        except FileNotFoundError as exc:
            raise GcpSetupError(
                "Cannot find gcloud on the app-server host. Check its installation and PATH.",
                reason="gcloudNotInstalled",
            ) from exc
        except Exception as exc:
            raise GcpSetupError(f"Google Cloud auth command failed: {exc}", reason="authCommandFailed") from exc

    hook = await run_config_change_hook(source="llm", file_path=str(SETTINGS_FILE))
    raise_if_config_change_blocked(hook, source="llm", file_path=str(SETTINGS_FILE))

    def _apply(settings: dict) -> None:
        providers = settings.setdefault("model_providers", {})
        if not isinstance(providers, dict):
            providers = {}
            settings["model_providers"] = providers
        gcp_entry = providers.get("gcp")
        if not isinstance(gcp_entry, dict):
            gcp_entry = {}
            providers["gcp"] = gcp_entry
        gcp_entry["project_id"] = clean_project
        gcp_entry["location"] = clean_location
        if clean_cred_file is not None:
            gcp_entry["credential_file"] = clean_cred_file
        else:
            gcp_entry.pop("credential_file", None)

        llm_section = settings.setdefault("llm", {})
        if isinstance(llm_section, dict):
            llm_gcp = llm_section.get("gcp")
            if not isinstance(llm_gcp, dict):
                llm_gcp = {}
                llm_section["gcp"] = llm_gcp
            llm_gcp["project_id"] = clean_project
            llm_gcp["location"] = clean_location
            if clean_cred_file is not None:
                llm_gcp["credential_file"] = clean_cred_file
            else:
                llm_gcp.pop("credential_file", None)

    await to_thread_cancel_safe(_update_settings_json, _apply)
    await to_thread_cancel_safe(
        lambda: reload_application_config(load_config, revoke_destinations=[resolved_url])
    )
    return {
        "project_id": clean_project,
        "location": clean_location,
        "credential_file": clean_cred_file,
        "base_url": resolved_url,
    }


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
