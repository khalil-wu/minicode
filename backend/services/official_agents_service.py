"""Independent connections to official agent runtimes; credentials stay with the CLI.

Codex speaks app-server JSON-RPC. Antigravity speaks ACP and owns its Google
login. This service does not turn either agent into a MiniCode HTTP LLM adapter.
"""
from __future__ import annotations

import asyncio
import contextlib
from dataclasses import dataclass, field
import hashlib
import inspect
import json
import logging
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import stat
import sys
import threading
import time
from typing import Any, Callable
from urllib.parse import parse_qs, urlsplit
import uuid

from backend.atomic_io import atomic_write_text, await_task_despite_cancellation, file_mutation_locks
from backend.security.credential_backend import load_credential_backend, resolve_credential_store_mode
from backend.vault.store import EnvVault, VaultRollbackError
from backend.network.credential_broker import (
    AWS_CA_BUNDLE_ENV_KEY,
    CODEX_PROXY_GIT_SSH_COMMAND_MARKER,
    CUSTOM_CA_ENV_KEYS,
    GIT_SSH_COMMAND_ENV_KEY,
    MANAGED_PROXY_CONTROL_ENV_KEYS,
    NO_PROXY_ENV_KEYS,
    PROXY_ACTIVE_ENV_KEY,
    PROXY_ENV_KEYS,
    PROXY_URL_ENV_KEYS,
    WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY,
    is_managed_mitm_ca_trust_bundle_path,
    marked_credential_dummy_env_keys,
    strip_managed_proxy_env,
)
from backend.config import STATE_ROOT
from backend.official_agents.model_catalog import AcpModelCatalog
from backend.official_agents.transport import AgentStartupError
from backend.runtime_env import _NON_INHERITABLE_ENV_NAMES
from backend.secret_redaction import redact_secrets

logger = logging.getLogger(__name__)
_QUOTA_PROVIDERS = frozenset({"codex", "antigravity", "claude", "cursor"})
_QUOTA_MAX_CONCURRENCY = 4
_QUOTA_FETCH_TIMEOUT_SECONDS = 20.0
_ACP_INSTALL_TIMEOUT_SECONDS = 1800.0


PROVIDERS = {
    "codex": {"name": "Codex", "command": "codex", "protocol": "codex", "args": ["app-server"], "login_mode": "browser", "runtime_kind": "cli", "supports_multi_account": True, "channel_label": "codex CLI · 浏览器授权", "installation_url": "https://developers.openai.com/codex/cli/"},
    "claude": {"name": "Claude Code", "command": "claude", "protocol": "claude", "args": [], "runtime_kind": "cli", "supports_multi_account": False, "channel_label": "本机 CLI · 终端登录", "login_command": "claude auth login", "login_args": ("auth", "login"), "installation_url": "https://claude.com/product/claude-code"},
    "cursor": {"name": "Cursor", "command": "node", "protocol": "cursor", "args": [], "login_mode": "browser", "runtime_kind": "sdk", "supports_multi_account": True, "channel_label": "官方 SDK · 浏览器授权", "installation_url": "https://cursor.com/docs/api/sdk/typescript"},
    "antigravity": {"name": "Antigravity", "command": "agy", "protocol": "acp", "args": [], "login_mode": "browser", "runtime_kind": "cli", "supports_multi_account": True, "can_install_managed": True, "channel_label": "官方托管 CLI (ACP) · Google 授权", "installation_url": "https://antigravity.google/docs/getting-started"},
    "qoder": {"name": "Qoder", "command": "qoder", "command_aliases": ("qodercli",), "protocol": "acp", "args": ["--acp"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "qoder", "channel_label": "ACP CLI · 支持一键安装", "login_command": "qoder login", "login_args": ("login",), "default_env_vars": ("QODER_PERSONAL_ACCESS_TOKEN",), "installation_url": "https://qoder.com"},
    "codebuddy": {"name": "CodeBuddy", "command": "codebuddy", "command_aliases": ("codebuddy-code",), "protocol": "acp", "args": ["--acp"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "codebuddy-code", "channel_label": "ACP CLI · 支持一键安装", "login_command": "codebuddy", "login_args": (), "default_env_vars": ("CODEBUDDY_API_KEY",), "installation_url": "https://www.codebuddy.cn/cli/"},
    "kimi": {"name": "Kimi Code", "command": "kimi", "protocol": "acp", "args": ["acp"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "kimi-code", "channel_label": "ACP CLI · 支持一键安装", "login_command": "kimi login", "login_args": ("login",), "installation_url": "https://moonshotai.github.io/kimi-code/"},
    "qwen": {"name": "Qwen Code", "command": "qwen", "protocol": "acp", "args": ["--acp", "--experimental-skills"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "qwen-code", "channel_label": "ACP CLI · 支持一键安装", "login_command": "qwen", "login_args": (), "installation_url": "https://qwenlm.github.io/qwen-code-docs/en/users/overview"},
    "minimax": {"name": "MiniMax Code", "command": "code-acp", "protocol": "acp", "args": ["acp"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "minimax-code", "channel_label": "ACP CLI · 支持一键安装", "default_env_vars": ("MINIMAX_API_KEY",), "installation_url": "https://agent.minimax.io"},
    "glm": {"name": "GLM Agent", "command": "glm-acp-agent", "protocol": "acp", "args": [], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "glm-acp-agent", "channel_label": "ACP CLI · 支持一键安装", "default_env_vars": ("ZHIPU_API_KEY", "GLM_API_KEY"), "installation_url": "https://github.com/stefandevo/glm-acp-agent"},
    "gemini": {"name": "Gemini CLI", "command": "gemini", "protocol": "acp", "args": ["--acp"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "gemini", "channel_label": "ACP CLI · 支持一键安装", "login_command": "gemini", "login_args": (), "default_env_vars": ("GEMINI_API_KEY",), "installation_url": "https://geminicli.com"},
    "copilot": {"name": "GitHub Copilot", "command": "copilot", "protocol": "acp", "args": ["--acp"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "github-copilot-cli", "channel_label": "ACP CLI · 支持一键安装", "login_command": "copilot", "login_args": (), "installation_url": "https://github.com/features/copilot/cli/"},
    "cline": {"name": "Cline", "command": "cline", "protocol": "acp", "args": ["--acp"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "cline", "channel_label": "ACP CLI · 支持一键安装", "login_command": "cline auth", "login_args": ("auth",), "installation_url": "https://cline.bot/cli"},
    "kilo": {"name": "Kilo", "command": "kilo", "command_aliases": ("kilocode",), "protocol": "acp", "args": ["acp"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "kilo", "channel_label": "ACP CLI · 支持一键安装", "login_command": "kilo auth", "login_args": ("auth",), "installation_url": "https://kilo.ai/"},
    "goose": {"name": "goose", "command": "goose", "protocol": "acp", "args": ["acp"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "goose", "channel_label": "ACP CLI · 支持一键安装", "login_command": "goose configure", "login_args": ("configure",), "installation_url": "https://block.github.io/goose/"},
    "mistral": {"name": "Mistral Vibe", "command": "vibe-acp", "command_aliases": ("vibe",), "protocol": "acp", "args": [], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "mistral-vibe", "channel_label": "ACP CLI · 支持一键安装", "login_command": "vibe --setup", "login_args": ("--setup",), "installation_url": "https://mistral.ai/products/vibe"},
    "droid": {"name": "Factory Droid", "command": "droid", "protocol": "acp", "args": ["exec", "--output-format", "acp-daemon"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "factory-droid", "channel_label": "ACP CLI · 支持一键安装", "login_command": "droid login", "login_args": ("login",), "installation_url": "https://factory.ai/product/cli"},
    "auggie": {"name": "Auggie CLI", "command": "auggie", "protocol": "acp", "args": ["--acp"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "auggie", "channel_label": "ACP CLI · 支持一键安装", "login_command": "auggie login", "login_args": ("login",), "installation_url": "https://www.augmentcode.com/"},
    "amp": {"name": "Amp", "command": "amp-acp", "command_aliases": ("amp",), "protocol": "acp", "args": [], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "amp-acp", "channel_label": "ACP CLI · 支持一键安装", "login_command": "amp login", "login_args": ("login",), "installation_url": "https://github.com/tao12345666333/amp-acp"},
    "junie": {"name": "Junie", "command": "junie", "protocol": "acp", "args": ["--acp=true"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "junie", "channel_label": "ACP CLI · 支持一键安装", "installation_url": "https://junie.jetbrains.com"},
    "devin": {"name": "Devin", "command": "devin", "protocol": "acp", "args": ["acp"], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "can_install_managed": True, "registry_agent_id": "devin", "channel_label": "ACP CLI · 支持一键安装", "login_command": "devin login", "login_args": ("login",), "installation_url": "https://docs.devin.ai/cli"},
    "grok": {"name": "Grok Build", "command": "grok", "protocol": "acp", "args": ["--permission-mode", "default", "agent", "stdio"], "runtime_kind": "cli", "supports_multi_account": False, "channel_label": "本机 CLI · 终端登录", "login_command": "grok login", "login_args": ("login",), "installation_url": "https://x.ai/cli"},
    "kiro": {"name": "Kiro", "command": "kiro-cli", "protocol": "acp", "args": ["acp", "--agent-engine=v3", "--auth-method=cli"], "runtime_kind": "cli", "supports_multi_account": False, "channel_label": "本机 CLI · 终端登录", "login_command": "kiro-cli login", "login_args": ("login",), "installation_url": "https://kiro.dev/docs/cli/"},
    "opencode": {"name": "OpenCode", "command": "opencode", "protocol": "opencode", "args": [], "runtime_kind": "cli", "supports_multi_account": False, "channel_label": "本机 CLI · 终端登录", "login_command": "opencode auth login", "login_args": ("auth", "login"), "installation_url": "https://opencode.ai"},
    "pi": {"name": "Pi", "command": "pi", "protocol": "pi", "args": ["--mode", "rpc", "--no-session"], "runtime_kind": "cli", "supports_multi_account": False, "channel_label": "本机 CLI · 终端登录", "login_command": "pi", "login_args": (), "installation_url": "https://pi.dev"},
    "muse": {"name": "Muse Code", "command": "muse", "protocol": "muse", "args": [], "runtime_kind": "cli", "supports_multi_account": False, "channel_label": "本机 CLI · 终端登录", "login_command": "muse login", "login_args": ("login",), "installation_url": "https://dev.meta.ai/docs/muse-code"},
    "fx": {"name": "fx", "command": "fx", "protocol": "acp", "args": ["acp"], "runtime_kind": "cli", "supports_multi_account": False, "channel_label": "本机 CLI · 终端登录", "login_command": "fx login", "login_args": ("login",), "installation_url": "https://fx.sh"},
    "acp": {"name": "ACP 智能体", "command": "", "protocol": "acp", "args": [], "login_mode": "native", "runtime_kind": "cli", "supports_multi_account": False, "channel_label": "ACP CLI · 原生认证", "login_command": "按所选 ACP 智能体的官方说明登录", "installation_url": "https://agentclientprotocol.com/"},
}


_LEGACY_PROXY_ACTIVE_ENV_KEYS: tuple[str, ...] = (
    "CODEX_PROXY_ACTIVE",
    "MINICODE_PROXY_ACTIVE",
)
_LEGACY_WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY = "MINICODE_WINDOWS_SANDBOX_PROXY_PORTS"

_BLOCKED_SECRET_ENV_NAMES = {
    "MINICODE_CODEX_CLI_PATH",
    "PATH", "HOME", "SHELL", "USER", "BROWSER", "NODE_OPTIONS",
    "PYTHONPATH", "PYTHONSTARTUP", "CODEX_HOME", "GEMINI_HOME",
    "LLM_PROXY_URL", "MINICODE_LLM_PROXY_URL",
    AWS_CA_BUNDLE_ENV_KEY,
    WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY,
    _LEGACY_WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY,
    *_LEGACY_PROXY_ACTIVE_ENV_KEYS,
    *(key.upper() for key in PROXY_ENV_KEYS),
    *_NON_INHERITABLE_ENV_NAMES,
}
_BLOCKED_SECRET_ENV_PREFIXES = ("LD_", "DYLD_")

_ALWAYS_STRIPPED_HOST_ENV_NAMES = frozenset(_NON_INHERITABLE_ENV_NAMES) | frozenset(
    {
        "MINICODE_CODEX_CLI_PATH",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CUSTOM_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "AWS_BEARER_TOKEN_BEDROCK",
        "OLLAMA_API_KEY",
        "LMSTUDIO_API_KEY",
        "LLM_PROVIDER",
        "MINICODE_SMALL_FAST_MODEL",
        "MINICODE_OAUTH_TOKEN",
        "MINICODE_STATIC_PREVIEW_TOKEN",
        "ANTHROPIC_FOUNDRY_API_KEY",
        "ANTHROPIC_CUSTOM_HEADERS",
        "AZURE_OPENAI_API_KEY",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "AWS_SECURITY_TOKEN",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "CHATGPT_ACCESS_TOKEN",
        "CODEX_API_KEY",
        "CODEX_HOME",
        "CODEX_CONNECTORS_TOKEN",
        "CODEX_WS_AUTH_TOKEN",
    }
) | frozenset(
    f"{provider}_{field}"
    for provider in ("OPENAI", "ANTHROPIC", "CUSTOM")
    for field in ("BASE_URL", "MODEL", "SMALL_FAST_MODEL", "WIRE_API", "REASONING_EFFORT", "IMAGE_BASE_URL")
)
# These CLIs explicitly support ambient authentication. Only pass their
# respective variables to that CLI, never to an unrelated agent or SDK.
_HOST_AUTH_OWNERS = {
    name: provider for provider, meta in PROVIDERS.items() for name in meta.get("default_env_vars", ())
}
_HOST_AUTH_OWNERS["XAI_API_KEY"] = "grok"
_ALWAYS_STRIPPED_HOST_ENV_PREFIXES = (
    "MINICODE_PROFILE_",
    "MINICODE_OPENAI_API_KEY",
    "MINICODE_ANTHROPIC_API_KEY",
    "MINICODE_CUSTOM_API_KEY",
    "MINICODE_OPENAI_IMAGE_API_KEY",
    "MINICODE_ANTHROPIC_IMAGE_API_KEY",
    "MINICODE_CUSTOM_IMAGE_API_KEY",
    "MINICODE_PROVIDER_CREDENTIAL_",
    "MINICODE_PROVIDER_HEADERS_",
    "OPENAI_API_KEY_",
    "ANTHROPIC_API_KEY_",
    "CUSTOM_API_KEY_",
)


def _is_stripped_host_env_key(key: str, provider: str, provider_removed: set[str]) -> bool:
    upper = key.upper()
    return (
        upper in _ALWAYS_STRIPPED_HOST_ENV_NAMES
        or _HOST_AUTH_OWNERS.get(upper, provider) != provider
        or upper in provider_removed
        or upper.startswith(_ALWAYS_STRIPPED_HOST_ENV_PREFIXES)
    )


def _valid_secret_name(name: str) -> bool:
    return bool(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", name)
                and name.upper() not in _BLOCKED_SECRET_ENV_NAMES
                and not name.upper().startswith(_BLOCKED_SECRET_ENV_PREFIXES))


def _uses_desktop_codex_cli(row: dict) -> bool:
    return (row["provider"] == "codex" and not row.get("binary_path")
            and os.environ.get("MINICODE_DESKTOP_OWNED") == "1"
            and "MINICODE_CODEX_CLI_PATH" in os.environ)


def _is_native_acp(provider: str) -> bool:
    meta = PROVIDERS.get(provider) or {}
    return meta.get("protocol") == "acp" and meta.get("login_mode") == "native"
_REMOVED_ENV = {
    "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL", "OPENAI_WIRE_API", "OPENAI_REASONING_EFFORT",
    "CODEX_API_KEY", "CODEX_HOME", "CODEX_MANAGED_BY_NPM",
    "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION", "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_GENAI_USE_VERTEXAI",
    "GCLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT", "AGY_ACP_CCPA_PROJECT", "AGY_ACP_ENABLE_OAUTH",
    "GEMINI_HOME", "AGY_ACP_FORCE_FILE_STORAGE", "AGY_CLI_DISABLE_AUTO_UPDATE", "BROWSER",
}
# Align with codex-rs/network-proxy/src/proxy.rs:639-705 (URL keys only for forwarding;
# control/marker keys are stripped via strip_managed_proxy_env and never populated with URLs).
_PROXY_ENV_KEYS: tuple[str, ...] = PROXY_URL_ENV_KEYS
_NO_PROXY_LOOPBACK = ("127.0.0.1", "localhost", "::1")


def _strip_internal_proxy_markers(environment: dict[str, str]) -> None:
    """Strip MiniCode/Codex managed proxy state while keeping user proxies intact."""
    for dummy_key in marked_credential_dummy_env_keys(environment):
        environment.pop(dummy_key, None)
    for control_key in (
        *MANAGED_PROXY_CONTROL_ENV_KEYS,
        *_LEGACY_PROXY_ACTIVE_ENV_KEYS,
        WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY,
        _LEGACY_WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY,
    ):
        environment.pop(control_key, None)
    for ca_key in (*CUSTOM_CA_ENV_KEYS, AWS_CA_BUNDLE_ENV_KEY):
        ca_val = environment.get(ca_key)
        if ca_val is not None and is_managed_mitm_ca_trust_bundle_path(ca_val):
            del environment[ca_key]
    if sys.platform == "darwin":
        git_ssh = environment.get(GIT_SSH_COMMAND_ENV_KEY)
        if git_ssh is not None and git_ssh.startswith(CODEX_PROXY_GIT_SSH_COMMAND_MARKER):
            del environment[GIT_SSH_COMMAND_ENV_KEY]


def _apply_official_agent_proxy_env(environment: dict[str, str]) -> None:
    """Align external CLI/SDK proxy env with MiniCode's explicit proxy and preserve loopback OAuth."""
    explicit_proxy = (
        environment.get("LLM_PROXY_URL", "").strip()
        or environment.get("MINICODE_LLM_PROXY_URL", "").strip()
    )
    managed_proxy_active = PROXY_ACTIVE_ENV_KEY in environment or any(
        legacy_key in environment for legacy_key in _LEGACY_PROXY_ACTIVE_ENV_KEYS
    )
    if managed_proxy_active:
        strip_managed_proxy_env(environment)
        for legacy_key in (
            *_LEGACY_PROXY_ACTIVE_ENV_KEYS,
            WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY,
            _LEGACY_WINDOWS_SANDBOX_PROXY_PORTS_ENV_KEY,
        ):
            environment.pop(legacy_key, None)
    else:
        _strip_internal_proxy_markers(environment)
    if explicit_proxy:
        for key in _PROXY_ENV_KEYS:
            environment[key] = explicit_proxy
    has_proxy = any(environment.get(key, "").strip() for key in _PROXY_ENV_KEYS)
    if not has_proxy:
        return
    no_proxy_targets = (
        NO_PROXY_ENV_KEYS
        if explicit_proxy
        else tuple(
            key
            for key in NO_PROXY_ENV_KEYS
            if key in ("NO_PROXY", "no_proxy") or environment.get(key, "").strip()
        )
    )
    for key in no_proxy_targets:
        existing = [entry.strip() for entry in environment.get(key, "").split(",") if entry.strip()]
        for host in _NO_PROXY_LOOPBACK:
            if host not in existing:
                existing.append(host)
        environment[key] = ",".join(existing)


class OfficialAgentError(ValueError):
    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


def _safe_message(error: BaseException) -> str:
    # Never publish arbitrary CLI stderr or protocol bodies; some runtimes put
    # credential exchanges in diagnostic output.
    if isinstance(error, OfficialAgentError):
        return str(error)
    if getattr(error, "safe", False) and str(error).strip():
        return redact_secrets(str(error).strip())[:500]
    if isinstance(error, (TimeoutError, asyncio.TimeoutError)):
        return "官方智能体响应超时，请重试。"
    if isinstance(error, FileNotFoundError):
        return "找不到官方智能体程序，请安装或指定可执行文件。"
    return "官方智能体连接失败，请检查安装和登录状态后重试。"


def _text(value: Any, field: str, *, limit: int = 1024) -> str:
    if not isinstance(value, str):
        raise OfficialAgentError(f"{field} 必须是文本。")
    result = value.strip()
    if len(result) > limit or any(ord(c) < 32 for c in result):
        raise OfficialAgentError(f"{field} 不是有效文本。")
    return result


def _authorization_url(value: Any, provider: str) -> str:
    if not isinstance(value, str) or len(value) > 16384 or any(c.isspace() for c in value):
        raise OfficialAgentError("官方智能体返回了无效授权地址。", 502)
    parsed = urlsplit(value)
    allowed = {"auth.openai.com", "auth0.openai.com", "chatgpt.com"} if provider == "codex" else {"accounts.google.com"}
    if provider == "cursor":
        allowed = {parsed.hostname} if parsed.hostname and (parsed.hostname == "cursor.com" or parsed.hostname.endswith(".cursor.com")) else set()
    if parsed.scheme != "https" or parsed.hostname not in allowed or parsed.username or parsed.password:
        raise OfficialAgentError("官方智能体返回了非官方授权地址。", 502)
    if provider == "antigravity":
        query = parse_qs(parsed.query)
        if (parsed.path != "/o/oauth2/auth" or parsed.fragment or query.get("response_type") != ["code"]
            or query.get("redirect_uri") != ["https://antigravity.google/oauth-callback"]
            or len(query.get("state", [])) != 1 or not query["state"][0] or len(query["state"][0]) > 512):
            raise OfficialAgentError("Antigravity 返回了无效的 Google 登录请求。", 502)
    return value


@dataclass
class _ConnectionSessions:
    # A new permission scope starts whenever login, account or executable
    # changes retire the connection's sessions, even between two turns.
    approval_scope: str = field(default_factory=lambda: uuid.uuid4().hex)
    stops: set[Callable] = field(default_factory=set)


class OfficialAgentsService:
    def __init__(self, *, state_dir: Path | None = None, client_factory: Callable | None = None):
        self.state_dir = Path(state_dir) if state_dir is not None else STATE_ROOT / ".minicode"
        self.config_path = self.state_dir / "official-agents.json"
        self._client_factory = client_factory
        self._snapshots: dict[str, dict] = {}
        self._quotas: dict[str, dict] = {}
        self._quota_tasks: dict[str, asyncio.Task] = {}
        self._tasks: dict[str, asyncio.Task] = {}
        self._operation_clients: dict[str, Any] = {}
        self._code_waiters: dict[str, asyncio.Future] = {}
        self._consent_waiters: dict[str, tuple[str, asyncio.Future]] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self._connect_locks: dict[str, asyncio.Lock] = {}
        self._uninstall_locks: dict[tuple[str, str], asyncio.Lock] = {}
        self._uninstalling_connections: dict[str, int] = {}
        self._uninstalling_runtimes: dict[tuple[str, str], dict[str, Any]] = {}
        self._sessions: dict[str, _ConnectionSessions] = {}
        self._quota_semaphore = asyncio.Semaphore(_QUOTA_MAX_CONCURRENCY)
        self._closed = False
        self._registry = None

    @property
    def registry(self):
        if self._registry is None:
            from backend.services.official_agent_registry import OfficialAgentRegistry
            self._registry = OfficialAgentRegistry(self.state_dir)
        return self._registry

    def _read(self) -> list[dict]:
        if not self.config_path.exists():
            return []
        try:
            payload = json.loads(self.config_path.read_text(encoding="utf-8"))
            rows = payload["connections"]
            if not isinstance(rows, list):
                raise ValueError("invalid connections")
            seen = set()
            normalized = []
            for idx, row in enumerate(rows):
                if not isinstance(row, dict) or not re.fullmatch(r"[a-f0-9]{32}", str(row.get("id", ""))):
                    logger.warning("Skipping malformed official-agents connection entry at index %d", idx)
                    continue
                if row["id"] in seen or row.get("provider") not in PROVIDERS:
                    logger.warning(
                        "Skipping duplicate or unsupported official-agents connection id=%s provider=%r",
                        row.get("id"),
                        row.get("provider"),
                    )
                    continue
                try:
                    validated = self._validate_config({key: value for key, value in row.items() if key != "id"})
                except OfficialAgentError as exc:
                    logger.warning(
                        "Skipping invalid official-agents connection id=%s: %s",
                        row.get("id"),
                        exc,
                    )
                    continue
                seen.add(row["id"])
                normalized.append({"id": row["id"], **validated})
            return normalized
        except (OSError, KeyError, ValueError) as exc:
            raise OfficialAgentError("官方智能体配置无法读取；请保留原文件并检查其格式。", 500) from exc

    def _write(self, rows: list[dict]) -> None:
        self.config_path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(self.config_path, json.dumps({"version": 1, "connections": rows}, ensure_ascii=False, indent=2) + "\n")

    def get_connection_config(self, connection_id: str) -> dict:
        row = next((row for row in self._read() if row["id"] == connection_id), None)
        if row is None:
            raise OfficialAgentError("官方智能体连接不存在。", 404)
        return dict(row)

    def _secret_file(self, connection_id: str) -> Path:
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", connection_id):
            raise OfficialAgentError("官方智能体连接标识无效。")
        return self.state_dir / "official-agents" / "secrets" / f"{connection_id}.json"

    @staticmethod
    def _secret_scope(row: dict) -> str:
        return f"official-agent:{row['provider']}:{row['id']}"

    def _secret_index(self, row: dict) -> tuple[set[str], dict[str, str] | None]:
        """Read names without asking the OS for a value. Flat JSON is legacy input only."""
        path = self._secret_file(row["id"])
        try:
            if path.parent.is_symlink() or path.parent.parent.is_symlink():
                raise ValueError
            try:
                info = path.lstat()
            except FileNotFoundError:
                return set(), None
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError
            if hasattr(os, "getuid") and (info.st_uid != os.getuid() or info.st_mode & 0o022):
                raise ValueError
            payload = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(payload, dict):
                raise ValueError
            legacy = None
            if payload.get("version") == 2:
                entries = payload.get("entries")
                if payload.get("backend") != "os-keyring" or not isinstance(entries, dict):
                    raise ValueError
                if any(not isinstance(entry, dict) or entry.get("scope") != self._secret_scope(row)
                       or set(entry) != {"scope", "description"} for entry in entries.values()):
                    raise ValueError
            else:
                if any(not isinstance(value, str) or not value or any(ord(c) < 32 for c in value)
                       for value in payload.values()):
                    raise ValueError
                legacy = entries = payload
            if any(not _valid_secret_name(key) for key in entries):
                raise ValueError
            return set(entries), legacy
        except (ValueError, OSError):
            raise OfficialAgentError("此连接的凭据索引不可用，请检查原文件和访问权限。", 503) from None

    def _connection_vault(self, row: dict) -> EnvVault:
        # Resolve once per explicit read or mutation. Never let an unavailable
        # keychain turn an automatic save into a new plaintext file.
        mode = resolve_credential_store_mode()
        backend = load_credential_backend(
            store_mode="keyring" if mode == "auto" else mode,
            file_path=self.state_dir / "credentials.json",
        )
        return EnvVault(self._secret_file(row["id"]), backend_factory=lambda: backend)

    def _read_env_secrets(self, row: dict) -> dict[str, str]:
        path = self._secret_file(row["id"])
        try:
            with file_mutation_locks([path]):
                names, legacy = self._secret_index(row)
                if not names:
                    return {}
                if legacy is not None:
                    return legacy
                vault = self._connection_vault(row)
                values = {}
                for name in sorted(names):
                    value = vault.get(name)
                    if not value:
                        raise OfficialAgentError("无法读取此连接的凭据，请重新授权或保存。", 503)
                    values[name] = value
                return values
        except OfficialAgentError:
            raise
        except Exception:
            raise OfficialAgentError("无法读取此连接的凭据，请检查安全存储访问权限。", 503) from None

    def _commit_env_secrets(self, row: dict, updates: dict[str, str], remove: bool, cancelled: threading.Event) -> None:
        connection_id = row["id"]
        path = self._secret_file(connection_id)

        def check_owner():
            if cancelled.is_set() or self._closed or self.get_connection_config(connection_id) != row:
                raise OfficialAgentError("连接状态已变更，请刷新后重试。", 409)

        try:
            with file_mutation_locks([self.config_path, path]):
                check_owner()
                names, legacy = self._secret_index(row)
                changes = {name: value for name, value in updates.items() if value or name in names}
                if remove:
                    changes = {name: "" for name in names} if legacy is None else {}
                elif not changes:
                    return
                elif legacy is not None:
                    # Migrate the entire legacy file on the first explicit edit.
                    changes = {**legacy, **changes}
                remaining = (names - changes.keys()) | {key for key, value in changes.items() if value}

                def verify_owner():
                    check_owner()
                    if self._secret_index(row) != (names, legacy):
                        raise OfficialAgentError("连接的凭据索引已变更，请刷新后重试。", 409)

                def publish():
                    rows = self._read() if remove else []
                    if remove:
                        self._write([item for item in rows if item["id"] != connection_id])
                    if remove or not remaining:
                        try:
                            path.unlink(missing_ok=True)
                        except OSError:
                            if remove:
                                self._write(rows)
                            raise

                if not changes:
                    publish()
                    return
                path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                if os.name != "nt":
                    path.parent.chmod(0o700)
                self._connection_vault(row).set_many(
                    {name: (value or None, "", self._secret_scope(row)) for name, value in changes.items()},
                    verify=True, before_publish=verify_owner, publish=publish,
                )
        except OfficialAgentError:
            raise
        except VaultRollbackError:
            raise OfficialAgentError("凭据更改未完成，部分安全存储操作无法恢复，请检查此连接。", 503) from None
        except Exception:
            raise OfficialAgentError("无法更改此连接的凭据，请检查安全存储访问权限。", 503) from None

    async def _change_env_secrets(self, row: dict, updates: dict[str, str], *, remove: bool = False) -> None:
        cancelled = threading.Event()
        task = asyncio.create_task(asyncio.to_thread(self._commit_env_secrets, row, updates, remove, cancelled))
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            cancelled.set()
            with contextlib.suppress(Exception):
                await await_task_despite_cancellation(task)
            raise

    def _allowed_secret_env_names(self, connection_id: str, row: dict) -> set[str]:
        methods = self._snapshots.get(connection_id, {}).get("auth_methods") or []
        allowed = {
            name
            for method in methods
            if isinstance(method, dict) and method.get("type") == "env_var"
            for name in (method.get("env_var_names") or ())
            if isinstance(name, str)
        }
        allowed.update(PROVIDERS[row["provider"]].get("default_env_vars") or ())
        return {name for name in allowed if _valid_secret_name(name)}

    def _managed_runtime_info(self, row: dict) -> dict | None:
        provider = row["provider"]
        configured = row.get("binary_path", "")
        if provider == "antigravity":
            from backend.services.antigravity_installer import _managed_root, managed_antigravity_info
            if configured:
                with contextlib.suppress(OSError, ValueError):
                    if not Path(configured).expanduser().resolve().is_relative_to(_managed_root(self.state_dir).resolve()):
                        return None
            info = managed_antigravity_info(self.state_dir)
            return {"kind": "antigravity", **info} if info is not None else None
        if not _is_native_acp(provider):
            return None
        install_id = row.get("registry_install")
        if install_id:
            info = self.registry.managed_install_info(install_id, configured or None)
            return {"kind": "registry", **info} if info is not None else None
        if not configured:
            registry_agent_id = PROVIDERS[provider].get("registry_agent_id")
            if registry_agent_id and not self._resolve_command_in_path(provider):
                resolved = self.registry.resolve_installed_binary(registry_agent_id)
                if resolved:
                    info = self.registry.managed_install_info(resolved[0], resolved[1])
                    return {"kind": "registry", **info} if info is not None else None
        return None

    def _catalog(self, connection_id: str) -> AcpModelCatalog:
        return AcpModelCatalog(self._secret_file(connection_id))

    def _defer_protected_acp(self, row: dict) -> bool:
        """Startup discovery must not unlock every installed account."""
        cid = row["id"]
        if not _is_native_acp(row["provider"]):
            return False
        try:
            if not self._secret_index(row)[0]:
                return False
        except OfficialAgentError as error:
            self._publish(cid, error=str(error), models=[], probe_succeeded=False)
            return True
        binary = self._resolve_binary(row)
        catalog = self._catalog(cid)
        owner = catalog.owner(row, binary)
        self._publish(
            cid, runtime={"available": binary is not None, "version": None, "path": binary,
                          "installation_url": PROVIDERS[row["provider"]]["installation_url"]},
            auth={"status": "unknown"}, probe_succeeded=False, verify_on_use=bool(owner),
            catalog_owner=owner, models=catalog.read(owner),
        )
        return True

    def _check_catalog_owner(self, row: dict, expected: str | None) -> None:
        if expected and (self._closed or not row["enabled"]
                or self._catalog(row["id"]).owner(row, self._resolve_binary(row)) != expected):
            raise OfficialAgentError("连接状态已变更，请刷新后重试。", 409)

    async def turn_launch_spec(self, binding: dict, cwd: str) -> dict:
        """Verify a restored ACP catalog before releasing a prompt to its owner."""
        def require_current_model(connection):
            if binding.get("model") and binding["model"] not in {item["id"] for item in connection["models"]}:
                raise OfficialAgentError("所选模型不再可用，请重新选择官方智能体模型。", 422)

        cid = binding["connection_id"]
        row = self.get_connection_config(cid)
        if row["provider"] != binding["provider"] or not row["enabled"]:
            raise OfficialAgentError("官方智能体连接已变更或停用。", 409)
        self._check_catalog_owner(row, self._snapshots.get(cid, {}).get("catalog_owner"))
        if not _is_native_acp(row["provider"]) or not self._secret_file(cid).exists():
            return self.connection_launch_spec(cid, cwd)
        async with self._lock(cid):
            if self._closed or self.get_connection_config(cid) != row:
                raise OfficialAgentError("连接状态已变更，请刷新后重试。", 409)
            if cid not in self._snapshots:
                self._defer_protected_acp(row)
            connection = self.get_connection(cid)["connection"]
            if not connection.get("verify_on_use"):
                if not connection["can_run"]:
                    raise OfficialAgentError(connection.get("error") or "请先验证官方智能体连接。", 409)
                require_current_model(connection)
                return await self._setup_spec(cid, cwd)
            probe_owner = self._snapshots[cid].get("catalog_owner")
            started_at = int(time.time() * 1000)
            try:
                # Use the setup directory and no prompt for the live probe.
                # Keep the same one-shot credential snapshot for the real turn.
                async with asyncio.timeout(90):
                    spec = await self._setup_spec(cid)
                    async with self._client(spec) as client:
                        self._capture_version(cid, client)
                        self._capture_auth_methods(cid, client, spec)
                        await self._other_refresh(cid, client, spec)
                self._publish(cid, probe_succeeded=True, verify_on_use=False)
            except Exception as error:
                message = _safe_message(error)
                # This probe runs inline, outside _start_operation. Record its
                # own terminal result without reusing an earlier login or retry.
                operation = {"id": uuid.uuid4().hex, "type": "refresh", "status": "error",
                             "started_at": started_at, "message": message}
                if isinstance(error, AgentStartupError):
                    try:
                        self._check_catalog_owner(self.get_connection_config(cid), probe_owner)
                    except OfficialAgentError:
                        # A replacement owner must keep its saved catalog and
                        # must not inherit this probe's models or diagnostic.
                        if self._snapshots.get(cid, {}).get("catalog_owner") == probe_owner:
                            self._snapshots.pop(cid, None)
                        raise
                    operation["failure_stage"] = "startup"
                    # A restored catalog cannot describe an unlaunchable CLI.
                    # Keep it on a cancelled probe or temporary vault denial.
                    self._catalog(cid).discard()
                self._publish(cid, error=message, models=[], probe_succeeded=False, verify_on_use=False,
                              operation=operation)
                raise OfficialAgentError(message, 503) from None
            checked = self.get_connection(cid)["connection"]
            if not checked["can_run"]:
                raise OfficialAgentError("官方智能体连接未通过验证，请重新授权。", 409)
            require_current_model(checked)
            return {**spec, "cwd": str(cwd), "verified_on_use": True}

    def _snapshot(self, row: dict) -> dict:
        cached = self._snapshots.get(row["id"], {})
        from backend.official_agents.runtime import supports_execution
        auth = cached.get("auth", {"status": "unknown"})
        meta = PROVIDERS[row["provider"]]
        managed_info = self._managed_runtime_info(row)
        login_command = meta.get("login_command")
        login_args = meta.get("login_args")
        if managed_info is not None and login_args is not None:
            managed_cmd = managed_info.get("path") or managed_info.get("command")
            if managed_cmd:
                login_command = shlex.join([managed_cmd, *login_args])
        runtime = cached.get("runtime")
        # A previously verified desktop binary may disappear before the next
        # probe. Do not offer its cached models for a launch that cannot run.
        if runtime and runtime.get("available") and _uses_desktop_codex_cli(row) and self._resolve_binary(row) is None:
            runtime = {**runtime, "available": False, "path": None, "version": None}
            cached = {**cached, "models": [], "probe_succeeded": False}
        operation = cached.get("operation") or {}
        can_run = bool(row["enabled"] and runtime and runtime.get("available") and cached.get("probe_succeeded")
            and not cached.get("error")
            and auth.get("status") not in {"signed_out", "error"} and supports_execution(row["provider"]))
        if not row["enabled"]:
            state = "disabled"
        elif operation.get("status") == "pending" and not can_run:
            state = "checking"
        elif runtime is not None and not runtime.get("available"):
            state = "not_installed"
        elif cached.get("error") or auth.get("status") == "error":
            state = "error"
        elif auth.get("status") == "signed_out":
            state = "signed_out"
        else:
            state = "ready" if can_run else "unverified"
        quota_entry = self._quotas.get(row["id"])
        quota = quota_entry.get("quota") if isinstance(quota_entry, dict) else None
        supports_logout = (
            bool(cached.get("auth_logout_supported", False))
            if _is_native_acp(row["provider"])
            else row["provider"] in {"codex", "cursor", "antigravity"}
        )
        registry_agent_id = row.get("registry_agent_id")
        if not registry_agent_id and row.get("registry_install"):
            with contextlib.suppress(OSError, ValueError, KeyError, TypeError):
                receipt_path = self.state_dir / "official-agent-registry" / "receipts" / (str(row["registry_install"]) + ".json")
                receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
                candidate = receipt.get("agent_id")
                if isinstance(candidate, str) and re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,127}", candidate):
                    registry_agent_id = candidate
        base_runtime = runtime or {
            "available": False,
            "version": None,
            "path": None,
            "installation_url": meta["installation_url"],
        }
        runtime_snapshot = {
            **base_runtime,
            "managed_installed": bool(managed_info is not None),
            **({"managed_size_bytes": managed_info["size_bytes"]} if managed_info is not None else {}),
        }
        try:
            configured_env_vars = sorted(self._secret_index(row)[0])
        except OfficialAgentError:
            configured_env_vars = []
        default_env_vars = list(meta.get("default_env_vars") or ())
        methods = list(cached.get("auth_methods") or [])
        if default_env_vars and not any(isinstance(method, dict) and method.get("type") == "env_var" for method in methods):
            methods.append({
                "id": "provider-env",
                "name": "API Key / 访问令牌",
                "description": "在此填写并保存环境变量凭据后会自动注入该智能体。",
                "type": "env_var",
                "env_var_names": default_env_vars,
                "link": meta["installation_url"],
            })
        has_methods = "auth_methods" in cached or bool(default_env_vars)
        return {
            **row,
            **({"registry_agent_id": registry_agent_id} if registry_agent_id and "registry_agent_id" not in row else {}),
            "state": state,
            "runtime": runtime_snapshot,
            "auth": {**auth, "supports_logout": supports_logout,
                **({"login_command": login_command} if login_command else {}),
                **({"plan": quota["plan"]} if isinstance(quota, dict) and quota.get("plan") and not auth.get("plan") else {}),
                **({"methods": methods} if has_methods else {}),
                **({"configured_env_vars": configured_env_vars} if configured_env_vars else {})},
            "models": cached.get("models", []),
            "can_run": can_run,
            **({"verify_on_use": True} if state == "unverified" and cached.get("verify_on_use")
               and configured_env_vars and runtime_snapshot["available"] and supports_execution(row["provider"]) else {}),
            **({"quota": quota} if isinstance(quota, dict) else {}),
            **({"operation": cached["operation"]} if cached.get("operation") else {}),
            **({"error": cached["error"]} if cached.get("error") else {}),
        }

    def list_connections(self) -> dict:
        return {"connections": [self._snapshot(row) for row in self._read()], "providers": [
            {"id": provider, "name": meta["name"], "installation_url": meta["installation_url"],
             "login_mode": meta.get("login_mode", "terminal"),
             "runtime_kind": meta.get("runtime_kind", "cli"),
             "supports_multi_account": bool(meta.get("supports_multi_account", False)),
             "can_install_managed": bool(meta.get("can_install_managed", False)),
             "channel_label": meta.get("channel_label", "本机 CLI · 终端登录"),
             **({"default_env_vars": list(meta["default_env_vars"])} if meta.get("default_env_vars") else {}),
             **({"login_command": meta["login_command"]} if meta.get("login_command") else {})}
            for provider, meta in PROVIDERS.items()]}

    def get_connection(self, connection_id: str) -> dict:
        return {"connection": self._snapshot(self.get_connection_config(connection_id))}

    def _lock(self, connection_id: str) -> asyncio.Lock:
        return self._locks.setdefault(connection_id, asyncio.Lock())

    def _validate_config(self, payload: dict, current: dict | None = None) -> dict:
        current = current or {}
        if set(payload) - {"provider", "name", "binary_path", "enabled", "arguments", "registry_install", "registry_agent_id", "auth_method_id"}:
            raise OfficialAgentError("官方智能体配置含不支持的字段。")
        provider = payload.get("provider", current.get("provider"))
        if provider not in PROVIDERS:
            raise OfficialAgentError("不支持的官方智能体类型。")
        if current and provider != current["provider"]:
            raise OfficialAgentError("不能更改连接的智能体类型；请添加新连接。")
        name = _text(payload.get("name", current.get("name", PROVIDERS[provider]["name"])), "名称", limit=100)
        binary_path = _text(payload.get("binary_path", current.get("binary_path", "")), "可执行文件路径", limit=4096)
        enabled = payload.get("enabled", current.get("enabled", True))
        if not isinstance(enabled, bool):
            raise OfficialAgentError("enabled 必须是布尔值。")
        if binary_path and not Path(binary_path).expanduser().is_absolute():
            raise OfficialAgentError("请填写可执行文件的绝对路径。")
        arguments = payload.get("arguments", current.get("arguments", []))
        if not isinstance(arguments, list) or len(arguments) > 64:
            raise OfficialAgentError("启动参数必须是最多 64 项的文本数组。")
        if any(not isinstance(value, str) or len(value) > 4096 or any(ord(c) < 32 for c in value) for value in arguments):
            raise OfficialAgentError("启动参数必须是有效文本。")
        arguments = list(arguments)
        if arguments and provider != "acp":
            raise OfficialAgentError("仅自定义 ACP 智能体接受额外启动参数。")
        registry_install = payload.get("registry_install", current.get("registry_install"))
        if registry_install is not None and (not _is_native_acp(provider) or not re.fullmatch(r"[a-f0-9]{32}", str(registry_install))):
            raise OfficialAgentError("ACP 安装记录无效。")
        registry_agent_id = payload.get("registry_agent_id", current.get("registry_agent_id"))
        if registry_agent_id is not None:
            if not _is_native_acp(provider):
                raise OfficialAgentError("仅 ACP 智能体接受目录标识。")
            registry_agent_id = _text(registry_agent_id, "ACP 目录标识", limit=128)
            if not registry_agent_id or not re.fullmatch(r"[a-z0-9][a-z0-9._-]*", registry_agent_id):
                raise OfficialAgentError("ACP 目录标识无效。")
        auth_method_id = payload.get("auth_method_id", current.get("auth_method_id"))
        if auth_method_id is not None:
            if not _is_native_acp(provider): raise OfficialAgentError("仅 ACP 智能体接受原生认证方式。")
            auth_method_id = _text(auth_method_id, "认证方式", limit=128)
            if not auth_method_id: raise OfficialAgentError("认证方式不能为空。")
        if current and (binary_path != current["binary_path"] or arguments != current.get("arguments", [])):
            auth_method_id = None
            if binary_path != current["binary_path"]:
                registry_install = None
                if "registry_agent_id" not in payload:
                    registry_agent_id = None
        return {"provider": provider, "name": name or PROVIDERS[provider]["name"], "binary_path": binary_path,
            "enabled": enabled, "arguments": arguments,
            **({"registry_install": registry_install} if registry_install else {}),
            **({"registry_agent_id": registry_agent_id} if registry_agent_id else {}),
            **({"auth_method_id": auth_method_id} if auth_method_id else {})}

    async def create(self, payload: dict) -> dict:
        config = self._validate_config(payload)
        row = {"id": uuid.uuid4().hex, **config}
        with file_mutation_locks([self.config_path]):
            rows = self._read()
            if len(rows) >= 32:
                raise OfficialAgentError("最多可以保存 32 个官方智能体连接。")
            self._write([*rows, row])
        return self.get_connection(row["id"])

    async def connect(self, provider: str) -> dict:
        provider = _text(provider, "智能体类型", limit=100)
        from backend.official_agents.runtime import supports_execution
        if provider not in PROVIDERS or not supports_execution(provider):
            raise OfficialAgentError("不支持的官方智能体类型。")
        # A provider button owns one connection choice. Concurrent clicks must
        # not allocate separate native profiles or restart a pending login.
        async with self._connect_locks.setdefault(provider, asyncio.Lock()):
            if self._closed:
                raise OfficialAgentError("官方智能体连接服务已关闭。", 409)
            rows = [row for row in self._read() if row["provider"] == provider]
            def priority(row):
                task = self._tasks.get(row["id"])
                return (bool(task is not None and not task.done()),
                    self._snapshot(row)["can_run"], row["enabled"])
            if rows:
                connection_id = max(rows, key=priority)["id"]
            else:
                if provider == "acp":
                    raise OfficialAgentError("请先配置所需 ACP 智能体的原生启动命令。", 409)
                connection_id = (await self.create({"provider": provider}))["connection"]["id"]
            if not self.get_connection_config(connection_id)["enabled"]:
                await self.update(connection_id, {"enabled": True})
            async with self._lock(connection_id):
                connection = self.get_connection(connection_id)["connection"]
                pending = self._tasks.get(connection_id)
                if connection["can_run"] or pending is not None and not pending.done():
                    return {"connection": connection}
                kind = "login" if PROVIDERS[provider].get("login_mode") in {"browser", "native"} else "refresh"
                return self._start_operation(connection_id, kind, connect=True)

    async def create_bound_conversation(self, repository, connection_id: str, model: str, *, reasoning_effort=None, **fields):
        """Materialize an official draft under the account mutation owner."""
        connection_id = _text(connection_id, "官方智能体连接", limit=128)
        model = _text(model, "官方智能体模型", limit=2048)
        if not connection_id:
            raise OfficialAgentError("请选择可用的官方智能体账号。")
        from backend.async_cleanup import to_thread_cancel_safe
        from backend.official_agents.session_store import OfficialSessionStore
        from backend.workspace.trust import is_workspace_trusted

        async with self._lock(connection_id):
            connection = self.get_connection(connection_id)["connection"]
            if self._closed or not (connection["can_run"] or connection.get("verify_on_use")):
                raise OfficialAgentError("官方智能体账号不可用，请在模型与账号中完成登录。", 409)
            if model and model not in {entry["id"] for entry in connection.get("models", [])}:
                raise OfficialAgentError("所选模型不再可用，请重新选择官方智能体模型。", 422)
            from backend.official_agents.reasoning import validate_reasoning_effort
            try:
                reasoning_effort = validate_reasoning_effort(connection.get("models", []), model, reasoning_effort)
            except ValueError as error:
                raise OfficialAgentError(str(error), 422) from error
            cwd = fields.get("execution_cwd") or fields.get("workspace_root") or ""
            if cwd:
                if cwd.startswith("file:") or not Path(cwd).is_dir():
                    raise OfficialAgentError("官方智能体需要可用的本机工作目录。", 422)
                if not is_workspace_trusted(Path(cwd)):
                    raise OfficialAgentError("请先打开并信任此工作目录，再使用官方智能体。", 403)
            elif not fields.get("projectless_base"):
                raise OfficialAgentError("请选择工作目录后再发送官方智能体对话。", 422)
            # Official runtimes own model choice and memory. Do not persist an
            # API override from the window that happened to contain this draft.
            fields = {**fields, "model_selection": None, "memory_mode": "disabled"}

            def materialize():
                with repository._store_lock():
                    command_id = fields.get("creation_command_id") or ""
                    known_ids = [fields.get("conversation_id") or ""]
                    if command_id:
                        known_ids.append("conv_" + hashlib.sha256(command_id.encode("utf-8")).hexdigest()[:24])
                    existing_ids = {owner for owner in known_ids if owner and repository.get_conversation_summary(owner) is not None}
                    created = repository.create_conversation(**fields)
                    store = OfficialSessionStore(repository)
                    if created.id in existing_ids:
                        binding = store.get(created.id)
                        if (binding is None or binding["connection_id"] != connection_id
                            or binding["provider"] != connection["provider"] or binding["model"] != model
                            or binding.get("reasoning_effort") != reasoning_effort):
                            raise OfficialAgentError("此创建请求已属于另一个账号或 API 对话，请重新发送。", 409)
                        return created
                    try:
                        store.bind(created.id, connection_id=connection_id, provider=connection["provider"],
                            label=connection["name"], model=model, reasoning_effort=reasoning_effort)
                    except BaseException:
                        # Only this newly allocated, empty owner may be rolled
                        # back. A replay must never delete an existing thread.
                        repository.delete_conversation(created.id)
                        raise
                    return created

            return await to_thread_cancel_safe(materialize)

    async def update(self, connection_id: str, payload: dict) -> dict:
        async with self._lock(connection_id):
            current = self.get_connection_config(connection_id)
            config = self._validate_config(payload, current)
            if {**current, **config} == current:
                return self.get_connection(connection_id)
            execution_changed = any(config.get(key) != current.get(key) for key in ("binary_path", "arguments", "auth_method_id"))
            disabling = current["enabled"] and not config["enabled"]
            if execution_changed or disabling:
                await self._cancel_current(connection_id)
                await self._stop_sessions(connection_id)
                if current["provider"] == "codex":
                    await self._invalidate_codex_pool(connection_id)
            with file_mutation_locks([self.config_path]):
                rows = self._read()
                if not any(row["id"] == connection_id for row in rows):
                    raise OfficialAgentError("官方智能体连接不存在。", 404)
                self._write([{**{k: v for k, v in row.items() if k not in {"registry_install", "registry_agent_id", "auth_method_id"}}, **config} if row["id"] == connection_id else row for row in rows])
            if execution_changed or disabling:
                self._catalog(connection_id).discard()
            if execution_changed or (disabling and _is_native_acp(current["provider"]) and self._secret_file(connection_id).exists()):
                self._snapshots.pop(connection_id, None)
                await self._clear_quota_cache(connection_id)
            elif disabling:
                await self._clear_quota_cache(connection_id)
            elif config["enabled"] and not current["enabled"] and connection_id not in self._snapshots:
                self._defer_protected_acp(self.get_connection_config(connection_id))
            return self.get_connection(connection_id)

    async def remove(self, connection_id: str) -> dict:
        async with self._lock(connection_id):
            row = self.get_connection_config(connection_id)
            await self._cancel_current(connection_id)
            await self._stop_sessions(connection_id)
            if row["provider"] == "codex":
                await self._invalidate_codex_pool(connection_id)
            await self._change_env_secrets(row, {}, remove=True)
            self._catalog(connection_id).discard()
            await self._clear_quota_cache(connection_id)
            self._snapshots.pop(connection_id, None)
            self._tasks.pop(connection_id, None)
        # Retain native profile and conversation history; removing a connection
        # is not authority to erase the official runtime's files.
        return {"removed": True, "id": connection_id}

    async def set_env_secrets(self, connection_id: str, values: dict[str, str]) -> dict:
        connection_id = _text(connection_id, "官方智能体连接", limit=128)
        if not isinstance(values, dict) or len(values) > 32:
            raise OfficialAgentError("环境变量凭据格式无效。")
        async with self._lock(connection_id):
            row = self.get_connection_config(connection_id)
            if self._closed or not row["enabled"]:
                raise OfficialAgentError("官方智能体连接已停用。", 409)
            allowed = self._allowed_secret_env_names(connection_id, row)
            updates = {}
            for raw_key, raw_value in values.items():
                if not isinstance(raw_key, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", raw_key):
                    raise OfficialAgentError("环境变量名称无效。")
                if raw_key not in allowed:
                    raise OfficialAgentError(f"此智能体不支持配置环境变量 {raw_key}。")
                if not isinstance(raw_value, str) or len(raw_value) > 8192 or any(ord(c) < 32 for c in raw_value):
                    raise OfficialAgentError("环境变量值无效。")
                updates[raw_key] = raw_value.strip()
            await self._change_env_secrets(row, updates)
            await self._cancel_current(connection_id)
            self._catalog(connection_id).discard()
            self._publish(connection_id, models=[], auth={"status": "unknown"}, probe_succeeded=False,
                          verify_on_use=False, catalog_owner=None)
            await self._stop_sessions(connection_id)
            if row["provider"] == "codex":
                await self._invalidate_codex_pool(connection_id)
            return self._start_operation(connection_id, "refresh")

    @staticmethod
    def _normalize_resolved_path(raw: str | None) -> Path | None:
        if not raw:
            return None
        with contextlib.suppress(OSError, ValueError):
            return Path(raw).expanduser().resolve()
        return None

    def _runtime_match_spec(self, managed_info: dict) -> dict[str, Any]:
        kind = managed_info["kind"]
        managed_path = self._normalize_resolved_path(managed_info.get("path") or managed_info.get("command"))
        if kind == "antigravity":
            from backend.services.antigravity_installer import _managed_root
            return {
                "kind": "antigravity",
                "install_id": None,
                "agent_id": None,
                "managed_path": managed_path,
                "install_dir": self._normalize_resolved_path(str(_managed_root(self.state_dir))),
            }
        install_id = managed_info["install_id"]
        return {
            "kind": "registry",
            "install_id": install_id,
            "agent_id": managed_info.get("agent_id"),
            "managed_path": managed_path,
            "install_dir": self._normalize_resolved_path(str(self.registry.root / "installs" / install_id)),
        }

    def _row_matches_managed_runtime(self, item: dict, spec: dict[str, Any]) -> bool:
        if spec["kind"] == "antigravity":
            if item.get("provider") != "antigravity":
                return False
            item_bin = item.get("binary_path", "")
            if not item_bin:
                return True
            resolved = self._normalize_resolved_path(item_bin)
            return bool(resolved is not None and spec["install_dir"] is not None and resolved.is_relative_to(spec["install_dir"]))
        install_id = spec["install_id"]
        if item.get("registry_install") == install_id:
            return True
        item_bin = item.get("binary_path", "")
        if item_bin:
            resolved = self._normalize_resolved_path(item_bin)
            if resolved is not None:
                if spec["managed_path"] is not None and resolved == spec["managed_path"]:
                    return True
                if spec["install_dir"] is not None and resolved.is_relative_to(spec["install_dir"]):
                    return True
            return False
        return bool(
            spec.get("agent_id")
            and PROVIDERS[item["provider"]].get("registry_agent_id") == spec["agent_id"]
            and not self._resolve_command_in_path(item["provider"])
        )

    def _matches_uninstalling_runtime(self, row: dict) -> bool:
        return any(self._row_matches_managed_runtime(row, spec) for spec in tuple(self._uninstalling_runtimes.values()))

    async def uninstall_runtime(self, connection_id: str) -> dict:
        connection_id = _text(connection_id, "官方智能体连接", limit=128)
        row = self.get_connection_config(connection_id)
        managed_info = self._managed_runtime_info(row)
        if managed_info is None:
            raise OfficialAgentError("该连接未使用 MiniCode 托管安装的运行时，无需卸载。", 409)
        spec = self._runtime_match_spec(managed_info)
        uninstall_key = ("antigravity", "antigravity") if spec["kind"] == "antigravity" else ("registry", str(spec["install_id"]))

        async with self._uninstall_locks.setdefault(uninstall_key, asyncio.Lock()):
            row = self.get_connection_config(connection_id)
            managed_info = self._managed_runtime_info(row)
            if managed_info is None:
                raise OfficialAgentError("该连接未使用 MiniCode 托管安装的运行时，无需卸载。", 409)
            spec = self._runtime_match_spec(managed_info)
            registered_connections: set[str] = set()
            self._uninstalling_runtimes[uninstall_key] = spec
            try:
                affected_ids: list[str] = []
                locked_ids: list[str] = []
                async with contextlib.AsyncExitStack() as stack:
                    while True:
                        rows = self._read()
                        target_ids = sorted({
                            connection_id,
                            *(item["id"] for item in rows if self._row_matches_managed_runtime(item, spec)),
                        })
                        for cid in target_ids:
                            if cid not in registered_connections:
                                self._uninstalling_connections[cid] = self._uninstalling_connections.get(cid, 0) + 1
                                registered_connections.add(cid)
                        if target_ids == locked_ids:
                            affected_ids = target_ids
                            break
                        await stack.aclose()
                        locked_ids = []
                        for cid in target_ids:
                            await stack.enter_async_context(self._lock(cid))
                            locked_ids.append(cid)

                    row = self.get_connection_config(connection_id)
                    managed_info = self._managed_runtime_info(row)
                    if managed_info is None:
                        raise OfficialAgentError("该连接未使用 MiniCode 托管安装的运行时，无需卸载。", 409)

                    for cid in affected_ids:
                        await self._cancel_current(cid)
                        await self._stop_sessions(cid)
                        await self._clear_quota_cache(cid)

                    try:
                        if spec["kind"] == "antigravity":
                            from backend.services.antigravity_installer import uninstall_managed_antigravity
                            removed = await uninstall_managed_antigravity(self.state_dir)
                            if not removed and spec["install_dir"] is not None and spec["install_dir"].exists():
                                raise OfficialAgentError("卸载托管 Antigravity 运行时失败，请检查文件占用或权限后重试。", 500)
                        else:
                            await self.registry.uninstall_package(spec["install_id"])
                            if spec["install_dir"] is not None and spec["install_dir"].exists():
                                raise OfficialAgentError("卸载托管 ACP 运行时失败，请检查文件占用或权限后重试。", 500)
                    except OfficialAgentError:
                        raise
                    except Exception as exc:
                        raise OfficialAgentError("卸载托管运行时失败，请检查文件占用或权限后重试。", 500) from exc

                    with file_mutation_locks([self.config_path]):
                        rows = self._read()
                        updated_rows = []
                        affected_set = set(affected_ids)
                        for item in rows:
                            if item["id"] in affected_set or self._row_matches_managed_runtime(item, spec):
                                if item["id"] not in affected_set:
                                    affected_set.add(item["id"])
                                    affected_ids.append(item["id"])
                                cleaned = {
                                    key: val for key, val in item.items()
                                    if key not in {"registry_install", "auth_method_id"}
                                }
                                item_bin = item.get("binary_path", "")
                                if item_bin:
                                    resolved_bin = self._normalize_resolved_path(item_bin)
                                    if resolved_bin is not None and (
                                        (spec["managed_path"] is not None and resolved_bin == spec["managed_path"])
                                        or (spec["install_dir"] is not None and resolved_bin.is_relative_to(spec["install_dir"]))
                                    ):
                                        cleaned["binary_path"] = ""
                                updated_rows.append(cleaned)
                            else:
                                updated_rows.append(item)
                        self._write(updated_rows)

                    for affected_id in affected_ids:
                        self._catalog(affected_id).discard()
                        latest_row = self.get_connection_config(affected_id)
                        system_binary = self._resolve_binary(latest_row)
                        if system_binary:
                            self._publish(
                                affected_id,
                                runtime={
                                    "available": True,
                                    "version": None,
                                    "path": system_binary,
                                    "installation_url": PROVIDERS[latest_row["provider"]]["installation_url"],
                                },
                                auth={"status": "unknown"},
                                models=[],
                                operation=None,
                                error=None,
                                probe_succeeded=False,
                            )
                        else:
                            self._publish(
                                affected_id,
                                runtime={
                                    "available": False,
                                    "version": None,
                                    "path": None,
                                    "installation_url": PROVIDERS[latest_row["provider"]]["installation_url"],
                                },
                                auth={"status": "signed_out"},
                                models=[],
                                operation=None,
                                error=None,
                                probe_succeeded=False,
                            )

                    return {"connection": self.get_connection(connection_id)["connection"], "uninstalled": True}
            finally:
                for cid in registered_connections:
                    remaining = self._uninstalling_connections.get(cid, 0) - 1
                    if remaining <= 0:
                        self._uninstalling_connections.pop(cid, None)
                    else:
                        self._uninstalling_connections[cid] = remaining
                self._uninstalling_runtimes.pop(uninstall_key, None)

    def register_session(self, connection_id: str, stop: Callable, *, catalog_owner: str | None = None) -> Callable:
        row = self.get_connection_config(connection_id)
        self._check_catalog_owner(row, catalog_owner)
        if not row["enabled"] or self._closed:
            raise OfficialAgentError("官方智能体连接已停用。", 409)
        if (
            self._lock(connection_id).locked()
            or self._uninstalling_connections.get(connection_id, 0) > 0
            or self._matches_uninstalling_runtime(row)
        ):
            raise OfficialAgentError("官方智能体连接正在更新，请稍后重试。", 409)
        group = self._sessions.get(connection_id)
        if group is None:
            group = self._sessions[connection_id] = _ConnectionSessions()
        group.stops.add(stop)
        return lambda: group.stops.discard(stop)

    def session_approval_scope(self, connection_id: str) -> str:
        return self._sessions[connection_id].approval_scope

    async def _invalidate_codex_pool(self, connection_id: str) -> None:
        from backend.official_agents.codex_pool import default_codex_pool

        pool = default_codex_pool()
        await pool.invalidate(connection_id)
        await pool.invalidate(str(self.state_dir / "official-agents" / "codex" / connection_id))

    async def _stop_sessions(self, connection_id: str) -> None:
        group = self._sessions.get(connection_id)
        if group is None:
            return
        for stop in tuple(group.stops):
            result = stop()
            if inspect.isawaitable(result):
                await result
        self._sessions.pop(connection_id, None)

    def _resolve_command_in_path(self, provider: str) -> str | None:
        meta = PROVIDERS[provider]
        commands = [meta["command"], *meta.get("command_aliases", ())]
        from backend.services.official_agent_registry import _augmented_path
        aug_path = _augmented_path(os.environ)
        for command in commands:
            if not command:
                continue
            try:
                found = shutil.which(command) or shutil.which(command, path=aug_path)
            except TypeError:
                found = shutil.which(command)
            if found:
                return found
        return None

    def _resolve_binary(self, row: dict) -> str | None:
        configured = row.get("binary_path", "")
        if configured:
            path = Path(configured).expanduser()
            return str(path) if path.is_file() and os.access(path, os.X_OK) else None
        if row["provider"] == "codex":
            # Use the same native app-server as the desktop. A PATH shim may
            # look for its installation under the isolated account's HOME.
            cli = Path(os.environ.get("MINICODE_CODEX_CLI_PATH", ""))
            with contextlib.suppress(OSError):
                if cli.is_absolute() and cli.is_file() and os.access(cli, os.X_OK):
                    return str(cli)
            # A managed desktop exports an empty value when its native runtime
            # failed verification. Never replace that decision with a PATH shim.
            if _uses_desktop_codex_cli(row):
                return None
        if row["provider"] == "cursor":
            editor_node = os.environ.get("MINICODE_EDITOR_NODE")
            if editor_node and Path(editor_node).is_file() and os.access(editor_node, os.X_OK):
                return editor_node
        if row["provider"] == "antigravity":
            from backend.services.antigravity_installer import resolve_managed_antigravity
            managed = resolve_managed_antigravity(self.state_dir)
            if managed:
                return managed
            return shutil.which("agy") or shutil.which("antigravity")
        found = self._resolve_command_in_path(row["provider"])
        if found:
            return found
        registry_agent_id = PROVIDERS[row["provider"]].get("registry_agent_id")
        if registry_agent_id:
            installed = self.registry.resolve_installed_binary(registry_agent_id)
            if installed:
                return installed[1]
        return None

    def connection_launch_spec(self, connection_id: str, cwd: str | Path | None = None) -> dict:
        row = self.get_connection_config(connection_id)
        binary = self._resolve_binary(row)
        if not binary:
            raise OfficialAgentError("找不到官方智能体程序，请安装或指定可执行文件。", 503)
        if not row["enabled"]:
            raise OfficialAgentError("官方智能体连接已停用。", 409)
        profile = self.state_dir / "official-agents" / row["provider"] / connection_id
        profile.mkdir(parents=True, exist_ok=True, mode=0o700)
        removed = _REMOVED_ENV if row["provider"] in {"codex", "antigravity"} else ({"META_API_KEY"} if row["provider"] == "muse" else set())
        environment = {
            key: value
            for key, value in os.environ.items()
            if not _is_stripped_host_env_key(key, row["provider"], removed)
        }
        for secret_key, secret_value in self._read_env_secrets(row).items():
            upper_secret = secret_key.upper()
            if upper_secret not in removed and upper_secret not in _NON_INHERITABLE_ENV_NAMES:
                environment[secret_key] = secret_value
        _apply_official_agent_proxy_env(environment)
        if row["provider"] == "codex":
            environment["CODEX_HOME"] = str(profile)
            args = ["app-server"]
        elif row["provider"] == "antigravity":
            acp = profile / "antigravity-acp"
            acp.mkdir(parents=True, exist_ok=True, mode=0o700)
            settings_path = acp / "settings.json"
            with file_mutation_locks([settings_path]):
                if not settings_path.exists():
                    atomic_write_text(settings_path, '{"auth":{"type":"oauth-personal"}}\n')
            # Native 1.5 requires an SSH environment to isolate file-backed
            # Google credentials across profiles (T3's official ACP integration).
            environment.update({"GEMINI_HOME": str(profile), "AGY_ACP_FORCE_FILE_STORAGE": "1",
                "AGY_CLI_DISABLE_AUTO_UPDATE": "1", "SSH_CONNECTION": "127.0.0.1 0 127.0.0.1 0",
                "PYTHONUNBUFFERED": "1"})
            helper = profile / "browser_noop.py"
            if not helper.exists():
                atomic_write_text(helper, "# Browser navigation belongs to MiniCode's explicit login action.\n")
            environment["BROWSER"] = f"{shlex.quote(sys.executable)} {shlex.quote(str(helper))} %s"
            args = ["acp", "--gemini-dir", str(profile), "--app-data-dir", "antigravity-acp"]
        else:
            args = list(PROVIDERS[row["provider"]]["args"])
            if row["provider"] == "acp":
                args.extend(row.get("arguments", []))
            if _is_native_acp(row["provider"]):
                from backend.services.official_agent_registry import _augmented_path
                path_key = next((key for key in environment if key.lower() == "path"), "PATH")
                environment[path_key] = _augmented_path(environment)
                install_id = row.get("registry_install")
                if not install_id and row["provider"] != "acp":
                    registry_agent_id = PROVIDERS[row["provider"]].get("registry_agent_id")
                    if registry_agent_id:
                        resolved = self.registry.resolve_installed_binary(registry_agent_id)
                        if resolved and resolved[1] == binary:
                            install_id = resolved[0]
                if install_id:
                    environment.update(self.registry.launch_environment(install_id, binary))
                    if row["provider"] != "acp":
                        receipt_args = self.registry.receipt_launch_args(install_id, binary)
                        if receipt_args is not None:
                            args = receipt_args
        workspace = Path(cwd) if cwd is not None else profile / "setup"
        if cwd is None:
            workspace.mkdir(parents=True, exist_ok=True, mode=0o700)
        return {"command": binary, "args": args, "env": environment, "cwd": str(workspace),
            "provider": row["provider"], "profile_path": str(profile), "protocol": PROVIDERS[row["provider"]]["protocol"],
            **({"auth_method_id": row["auth_method_id"]} if row.get("auth_method_id") else {})}

    async def _setup_spec(self, connection_id: str, cwd: str | None = None) -> dict:
        # Only connections with a credential index may need to wait for an OS
        # prompt. Keep the original login and cancellation ordering otherwise.
        if self._secret_file(connection_id).exists():
            from backend.async_cleanup import to_thread_cancel_safe
            row = self.get_connection_config(connection_id)
            owner = self._catalog(connection_id).owner(row, self._resolve_binary(row))
            spec = await to_thread_cancel_safe(self.connection_launch_spec, connection_id, cwd)
            self._check_catalog_owner(self.get_connection_config(connection_id), owner)
            if owner:
                spec["catalog_owner"] = owner
            return spec
        return self.connection_launch_spec(connection_id, cwd)

    def _client(self, spec: dict, *, auth_setup=False):
        # The launch and its ACP handshake must see one credential snapshot.
        # Do not keep it in the public connection state or across operations.
        if auth_setup:
            spec["auth_setup"] = True
        if self._client_factory is not None:
            return self._client_factory(spec)
        from backend.official_agents.transport import open_official_agent
        return open_official_agent(spec)

    def _publish(self, connection_id: str, **changes) -> None:
        auth = changes.get("auth")
        if isinstance(auth, dict) and auth.get("status") in {"signed_out", "error"}:
            # Some native probes return a model list even when authentication
            # failed. Keep the account identity and diagnostic, not that list.
            changes.update(models=[], verify_on_use=False)
            self._catalog(connection_id).discard()
            if auth["status"] == "signed_out":
                self._quotas.pop(connection_id, None)
        self._snapshots.setdefault(connection_id, {}).update(changes)

    def _set_quota(self, connection_id: str, quota: dict | None) -> None:
        from backend.services.official_agent_quotas import QUOTA_CACHE_TTL_SECONDS, sanitize_quota
        cleaned = sanitize_quota(quota)
        if cleaned is None:
            return
        self._quotas[connection_id] = {
            "quota": cleaned,
            "fresh_until": time.monotonic() + QUOTA_CACHE_TTL_SECONDS,
        }

    async def _clear_quota_cache(self, connection_id: str) -> None:
        self._quotas.pop(connection_id, None)
        task = self._quota_tasks.pop(connection_id, None)
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    def _operation(self, connection_id: str, operation_id: str, **changes) -> None:
        operation = self._snapshots.get(connection_id, {}).get("operation", {})
        if operation.get("id") == operation_id:
            self._publish(connection_id, operation={**operation, **changes})

    def _start_operation(self, connection_id: str, kind: str, method_id: str | None = None, *, connect=False) -> dict:
        operation_id = uuid.uuid4().hex
        previously_ready = bool(kind == "refresh" and self._snapshots.get(connection_id, {}).get("probe_succeeded"))
        self._publish(connection_id, error=None, probe_succeeded=previously_ready, operation={"id": operation_id, "type": kind,
            "status": "pending", "started_at": int(time.time() * 1000)})
        task = asyncio.create_task(self._perform(connection_id, operation_id, kind, method_id, connect=connect),
            name=f"official-agent-{kind}:{connection_id}")
        self._tasks[connection_id] = task
        return self.get_connection(connection_id)

    async def warm_enabled_connections(self) -> None:
        """Background-probe enabled connections at startup so signed-in accounts do not stay unverified."""
        if self._closed:
            return
        try:
            rows = self._read()
        except OfficialAgentError:
            return
        for row in rows:
            if self._closed:
                break
            if not row.get("enabled"):
                continue
            connection_id = row["id"]
            if connection_id in self._snapshots or connection_id in self._tasks:
                continue
            try:
                if self._defer_protected_acp(row):
                    continue
                await self.start(connection_id, "refresh")
            except OfficialAgentError:
                continue

    def _finish_operation(self, connection_id: str, operation_id: str, *, connect=False) -> None:
        self._publish(connection_id, probe_succeeded=True, verify_on_use=False)
        connection = self.get_connection(connection_id)["connection"]
        changes = {"status": "completed", "authorization_url": None, "requires_code": False, "requires_consent": False}
        if connection["auth"].get("status") == "error":
            changes.update(
                status="error",
                message=connection["auth"].get("message") or "官方智能体账号校验失败，请检查订阅权限或重新登录。",
            )
        elif connect and not connection["can_run"]:
            methods = connection["auth"].get("methods", [])
            login_command = connection["auth"].get("login_command")
            if not _is_native_acp(connection["provider"]) and login_command:
                message = f"请在本机终端运行 {login_command}，完成后刷新连接。"
            elif any(method["type"] == "agent" for method in methods):
                message = "请选择此智能体实际提供的登录方式继续登录。"
            elif any(method["type"] == "terminal" for method in methods):
                message = "请在本机终端按此智能体提供的命令完成登录，完成后刷新连接。"
            elif any(method["type"] == "env_var" for method in methods):
                message = "请按此智能体的原生凭据说明设置所需环境变量，完成后刷新连接。"
            elif connection["provider"] != "acp" and login_command:
                message = f"请在本机终端运行 {login_command}，完成后刷新连接。"
            else:
                message = "此智能体尚未确认登录，请按官方说明完成登录后刷新连接。"
            changes.update(status="requires_action", message=message)
        self._operation(connection_id, operation_id, **changes)

    async def start(self, connection_id: str, kind: str, method_id: str | None = None) -> dict:
        if kind not in {"refresh", "login", "install"}:
            raise OfficialAgentError("不支持的连接操作。")
        async with self._lock(connection_id):
            row = self.get_connection_config(connection_id)
            if self._closed or not row["enabled"]:
                raise OfficialAgentError("官方智能体连接已停用。", 409)
            if kind == "install" and not PROVIDERS[row["provider"]].get("can_install_managed"):
                raise OfficialAgentError("该智能体暂不支持一键安装托管运行时。", 409)
            if kind == "login" and PROVIDERS[row["provider"]].get("login_mode") not in {"browser", "native"}:
                raise OfficialAgentError("请在本机终端运行 " + PROVIDERS[row["provider"]]["login_command"] + "，完成后刷新连接。", 409)
            if kind == "login" and _is_native_acp(row["provider"]):
                methods = self._snapshots.get(connection_id, {}).get("auth_methods", [])
                if method_id is None:
                    usable = [method for method in methods if method["type"] == "agent"]
                    if len(usable) != 1:
                        raise OfficialAgentError("请先刷新连接，并选择智能体实际提供的登录方式。", 409)
                    method_id = usable[0]["id"]
                if not any(method["id"] == method_id and method["type"] == "agent" for method in methods):
                    raise OfficialAgentError("此登录方式不可用，请按智能体提供的终端或凭据说明完成登录。", 409)
            pending = self._tasks.get(connection_id)
            if pending is not None and not pending.done():
                raise OfficialAgentError("该连接已有正在进行的操作。", 409)
            if kind == "login":
                await self._stop_sessions(connection_id)
                await self._clear_quota_cache(connection_id)
                if row["provider"] == "codex":
                    await self._invalidate_codex_pool(connection_id)
            return self._start_operation(connection_id, kind, method_id)

    async def install_provider(self, provider: str) -> dict:
        provider = _text(provider, "智能体类型", limit=100)
        from backend.official_agents.runtime import supports_execution
        if provider not in PROVIDERS or not supports_execution(provider):
            raise OfficialAgentError("不支持的官方智能体类型。")
        if not PROVIDERS[provider].get("can_install_managed"):
            raise OfficialAgentError("该智能体暂不支持一键安装托管运行时。", 409)
        async with self._connect_locks.setdefault(provider, asyncio.Lock()):
            if self._closed:
                raise OfficialAgentError("官方智能体连接服务已关闭。", 409)
            rows = [row for row in self._read() if row["provider"] == provider]
            def priority(row):
                task = self._tasks.get(row["id"])
                return (bool(task is not None and not task.done()),
                    self._snapshot(row)["can_run"], row["enabled"])
            if rows:
                connection_id = max(rows, key=priority)["id"]
            else:
                connection_id = (await self.create({"provider": provider}))["connection"]["id"]
            if not self.get_connection_config(connection_id)["enabled"]:
                await self.update(connection_id, {"enabled": True})
            async with self._lock(connection_id):
                connection = self.get_connection(connection_id)["connection"]
                pending = self._tasks.get(connection_id)
                if pending is not None and not pending.done():
                    return {"connection": connection}
                return self._start_operation(connection_id, "install")

    def _update_persisted_row(self, connection_id: str, mutator: Callable[[dict], dict]) -> None:
        with file_mutation_locks([self.config_path]):
            rows = self._read()
            if not any(item["id"] == connection_id for item in rows):
                raise OfficialAgentError("官方智能体连接不存在。", 404)
            self._write([mutator(item) if item["id"] == connection_id else item for item in rows])

    async def _perform(self, connection_id: str, operation_id: str, kind: str, method_id: str | None = None, *, connect=False) -> None:
        from backend.async_cleanup import to_thread_cancel_safe
        try:
            row = self.get_connection_config(connection_id)
            if kind == "install":
                if row["provider"] == "antigravity":
                    from backend.services.antigravity_installer import install_managed_antigravity, _MANAGED_SIZE_CACHE, _managed_root
                    async with asyncio.timeout(_ACP_INSTALL_TIMEOUT_SECONDS):
                        installed = await install_managed_antigravity(
                            self.state_dir,
                            on_progress=lambda message: self._operation(connection_id, operation_id, message=message),
                        )
                    _MANAGED_SIZE_CACHE.pop(str(_managed_root(self.state_dir)), None)
                    if row.get("binary_path"):
                        configured_path = Path(row["binary_path"]).expanduser()
                        if not (configured_path.is_file() and os.access(configured_path, os.X_OK)):
                            await to_thread_cancel_safe(
                                self._update_persisted_row,
                                connection_id,
                                lambda item: {**item, "binary_path": ""},
                            )
                    self._publish(
                        connection_id,
                        runtime={
                            "available": True,
                            "version": installed["version"],
                            "path": installed["path"],
                            "installation_url": PROVIDERS[row["provider"]]["installation_url"],
                        },
                        error=None,
                    )
                    self._operation(
                        connection_id,
                        operation_id,
                        message=f"正在校验 Antigravity {installed['version']} 连接…",
                    )
                    try:
                        async with asyncio.timeout(12):
                            spec = await self._setup_spec(connection_id)
                            async with self._client(spec) as client:
                                self._operation_clients[connection_id] = client
                                self._capture_version(connection_id, client)
                                await self._antigravity_refresh(connection_id, client, spec)
                        self._finish_operation(connection_id, operation_id, connect=False)
                    except Exception:
                        self._publish(connection_id, auth={"status": "signed_out"}, models=[], error=None, probe_succeeded=False)
                        self._operation(
                            connection_id,
                            operation_id,
                            status="completed",
                            authorization_url=None,
                            requires_code=False,
                            requires_consent=False,
                            message=f"Antigravity {installed['version']} 已安装，请点击“登录”完成 Google 授权。",
                        )
                    return

                registry_agent_id = PROVIDERS[row["provider"]].get("registry_agent_id")
                if not registry_agent_id:
                    raise OfficialAgentError("该智能体暂不支持一键安装托管运行时。", 409)
                async with asyncio.timeout(_ACP_INSTALL_TIMEOUT_SECONDS):
                    installed = await self.registry.install_package(
                        registry_agent_id,
                        on_progress=lambda message: self._operation(connection_id, operation_id, message=message),
                    )
                await to_thread_cancel_safe(
                    self._update_persisted_row,
                    connection_id,
                    lambda item: {
                        **item,
                        "binary_path": installed["command"],
                        "registry_install": installed["install_id"],
                    },
                )
                self._publish(
                    connection_id,
                    runtime={
                        "available": True,
                        "version": installed["version"],
                        "path": installed["command"],
                        "installation_url": PROVIDERS[row["provider"]]["installation_url"],
                    },
                    error=None,
                )
                provider_name = PROVIDERS[row["provider"]]["name"]
                self._operation(
                    connection_id,
                    operation_id,
                    message=f"正在校验 {provider_name} {installed['version']} 连接…",
                )
                try:
                    async with asyncio.timeout(15):
                        spec = await self._setup_spec(connection_id)
                        async with self._client(spec) as client:
                            self._operation_clients[connection_id] = client
                            self._capture_version(connection_id, client)
                            self._capture_auth_methods(connection_id, client, spec)
                            await self._other_refresh(connection_id, client, spec)
                    self._finish_operation(connection_id, operation_id, connect=False)
                except Exception:
                    self._publish(connection_id, auth={"status": "signed_out"}, models=[], error=None, probe_succeeded=False)
                    self._operation(
                        connection_id,
                        operation_id,
                        status="completed",
                        authorization_url=None,
                        requires_code=False,
                        requires_consent=False,
                        message=f"{provider_name} {installed['version']} 已安装，请按提示完成登录后验证连接。",
                    )
                return
            binary = self._resolve_binary(row)
            self._publish(connection_id, runtime={"available": binary is not None, "version": None, "path": binary,
                "installation_url": PROVIDERS[row["provider"]]["installation_url"]})
            if not binary:
                raise OfficialAgentError("找不到官方智能体程序，请安装或指定可执行文件。", 503)
            async with asyncio.timeout(360 if kind == "login" else 90):
                if PROVIDERS[row["provider"]]["protocol"] in {"claude", "pi", "cursor", "muse", "opencode"}:
                    if row["provider"] == "cursor" and kind == "login":
                        if connect:
                            await self._dedicated_refresh(connection_id, "cursor")
                        if not connect or self._snapshots.get(connection_id, {}).get("auth", {}).get("status") == "signed_out":
                            from backend.official_agents.sdk_runtime import start_cursor_login
                            async def on_url(value):
                                self._operation(connection_id, operation_id, authorization_url=_authorization_url(value, "cursor"),
                                    message="在浏览器中完成 Cursor 登录。")
                            await start_cursor_login(self.connection_launch_spec(connection_id), on_url)
                            await self._stop_sessions(connection_id)
                            await self._clear_quota_cache(connection_id)
                            await self._dedicated_refresh(connection_id, "cursor")
                    else:
                        await self._dedicated_refresh(connection_id, row["provider"])
                    self._finish_operation(connection_id, operation_id, connect=connect)
                    return
                if row["provider"] == "antigravity" and kind == "login":
                    await self._antigravity_login(connection_id, operation_id)
                    await self._stop_sessions(connection_id)
                    await self._clear_quota_cache(connection_id)
                spec = await self._setup_spec(connection_id)
                async with self._client(spec, auth_setup=kind == "login" and _is_native_acp(row["provider"])) as client:
                    self._operation_clients[connection_id] = client
                    self._capture_version(connection_id, client)
                    if row["provider"] == "codex":
                        if connect:
                            await self._codex_refresh(connection_id, client)
                        if kind == "login" and (not connect or self._snapshots[connection_id]["auth"]["status"] == "signed_out"):
                            await self._codex_login(connection_id, operation_id, client)
                            await self._stop_sessions(connection_id)
                            await self._invalidate_codex_pool(connection_id)
                            await self._clear_quota_cache(connection_id)
                            await self._codex_refresh(connection_id, client)
                        elif not connect:
                            await self._codex_refresh(connection_id, client)
                    elif row["provider"] == "antigravity":
                        await self._antigravity_refresh(connection_id, client, spec)
                    else:
                        if _is_native_acp(row["provider"]):
                            self._capture_auth_methods(connection_id, client, spec)
                            if kind == "login":
                                if connect and row["provider"] != "acp":
                                    await self._other_refresh(connection_id, client, spec)
                                    auth_status = (self._snapshots.get(connection_id, {}).get("auth") or {}).get("status")
                                    if auth_status != "signed_out" and not self._snapshots.get(connection_id, {}).get("error"):
                                        self._finish_operation(connection_id, operation_id, connect=False)
                                        return
                                if connect:
                                    usable = [method for method in self._snapshots[connection_id]["auth_methods"] if method["type"] == "agent"]
                                    preferred = next((method for method in usable if method["id"] == row.get("auth_method_id")), None)
                                    method_id = preferred["id"] if preferred else usable[0]["id"] if len(usable) == 1 else None
                                    if method_id is None:
                                        if row["provider"] == "acp":
                                            await self._other_refresh(connection_id, client, spec)
                                        self._finish_operation(connection_id, operation_id, connect=True)
                                        return
                                await self._acp_login(connection_id, operation_id, client, method_id)
                                await self._stop_sessions(connection_id)
                                await self._clear_quota_cache(connection_id)
                        await self._other_refresh(connection_id, client, spec)
            self._finish_operation(connection_id, operation_id, connect=connect)
        except asyncio.CancelledError:
            self._operation(connection_id, operation_id, status="cancelled", authorization_url=None, requires_code=False, requires_consent=False)
            raise
        except Exception as exc:
            message = _safe_message(exc)
            # A pending refresh can keep the last verified models available.
            # On terminal failure invalidate both the live and saved lists.
            self._publish(connection_id, error=message, models=[], probe_succeeded=False, verify_on_use=False)
            self._catalog(connection_id).discard()
            self._operation(connection_id, operation_id, status="error", message=message, authorization_url=None,
                requires_code=False, requires_consent=False,
                **({"failure_stage": "startup"} if isinstance(exc, AgentStartupError) else {}))
        finally:
            self._operation_clients.pop(connection_id, None)
            consent = self._consent_waiters.pop(connection_id, None)
            if consent is not None and not consent[1].done():
                consent[1].cancel()
            waiter = self._code_waiters.pop(connection_id, None)
            if waiter is not None and not waiter.done():
                waiter.cancel()

    def _capture_version(self, connection_id: str, client: Any) -> None:
        initialized = getattr(client, "initialize_result", {}) or {}
        version = (initialized.get("agentInfo") or {}).get("version")
        if not version:
            match = re.search(r"/(\d+[^\s]*)", str(initialized.get("userAgent", "")))
            version = match.group(1) if match else None
        runtime = self._snapshots.get(connection_id, {}).get("runtime", {})
        self._publish(connection_id, runtime={**runtime, "version": str(version)[:100] if version else None})

    def _capture_auth_methods(self, connection_id: str, client: Any, spec: dict) -> None:
        methods = []
        initialized = getattr(client, "initialize_result", {}) or {}
        seen = set()
        for entry in initialized.get("authMethods", [])[:32]:
            if not isinstance(entry, dict): continue
            method_id = entry.get("id")
            kind = entry.get("type", "agent")
            if (not isinstance(method_id, str) or not method_id or len(method_id) > 128
                or method_id in seen or kind not in {"agent", "terminal", "env_var"}): continue
            method = {"id": method_id, "name": str(entry.get("name") or method_id)[:160],
                "description": str(entry.get("description") or "")[:1024], "type": kind}
            if kind == "terminal":
                from backend.services.official_agent_registry import _arguments
                try:
                    options = _arguments(entry)
                    prefix = " ".join(f"{key}={shlex.quote(value)}" for key, value in options["env"].items())
                    parts = [spec["command"], *spec["args"], *options["args"]]
                    command = ((prefix + " ") if prefix else "") + shlex.join(parts)
                    if len(command) <= 4096:
                        method["command"] = command
                except ValueError:
                    continue
            if kind == "env_var":
                method["env_var_names"] = [variable["name"] for variable in entry.get("vars", [])[:16]
                    if isinstance(variable, dict) and isinstance(variable.get("name"), str)
                    and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", variable["name"])]
                try:
                    from backend.services.official_agent_registry import _https
                    if entry.get("link"): method["link"] = _https(entry["link"])
                except ValueError:
                    pass
            seen.add(method_id)
            methods.append(method)
        self._publish(connection_id, auth_methods=methods,
            auth_logout_supported=bool(((initialized.get("agentCapabilities") or {}).get("auth") or {}).get("logout")))

    async def _acp_login(self, connection_id: str, operation_id: str, client: Any, method_id: str) -> None:
        # Recheck the freshly initialized runtime, because an executable can be
        # upgraded after discovery. Only native agent methods use authenticate.
        if not any(method["id"] == method_id and method["type"] == "agent"
            for method in self._snapshots[connection_id].get("auth_methods", [])):
            raise OfficialAgentError("智能体不再提供所选登录方式，请刷新后重试。", 409)
        authenticate = asyncio.create_task(client.request("authenticate", {"methodId": method_id}, timeout=None))
        next_event = None
        try:
            while not authenticate.done():
                next_event = asyncio.create_task(client.notifications.get())
                done, _ = await asyncio.wait([authenticate, next_event], return_when=asyncio.FIRST_COMPLETED)
                if authenticate in done:
                    break
                event = next_event.result()
                next_event = None
                if event.get("method") == "_transport/closed":
                    raise OfficialAgentError("ACP 登录进程已退出，请重新登录。", 502)
                if "id" not in event: continue
                if event.get("method") != "elicitation/create":
                    await client.respond(event["id"], error={"code": -32601, "message": "Account setup does not execute tools"})
                    continue
                request = event.get("params") or {}
                from backend.services.official_agent_registry import _https
                try:
                    url = _https(request.get("url"))
                    interaction_id = _text(request.get("elicitationId"), "授权请求", limit=128)
                    if request.get("mode") != "url" or not interaction_id: raise ValueError("unsupported elicitation")
                except (ValueError, OfficialAgentError):
                    await client.respond(event["id"], result={"action": "decline"})
                    continue
                waiter = asyncio.get_running_loop().create_future()
                self._consent_waiters[connection_id] = (interaction_id, waiter)
                self._operation(connection_id, operation_id, authorization_url=url, requires_consent=True,
                    interaction_id=interaction_id, message="此智能体请求在浏览器中继续登录。")
                done, _ = await asyncio.wait([waiter, authenticate], return_when=asyncio.FIRST_COMPLETED)
                if authenticate in done:
                    await authenticate
                    break
                action = waiter.result()
                self._consent_waiters.pop(connection_id, None)
                await client.respond(event["id"], result={"action": action})
                self._operation(connection_id, operation_id, authorization_url=None, interaction_id=None, requires_consent=False)
            await authenticate
            from backend.async_cleanup import to_thread_cancel_safe
            await to_thread_cancel_safe(
                self._update_persisted_row,
                connection_id,
                lambda row: {**row, "auth_method_id": method_id},
            )
        finally:
            for task in (authenticate, next_event):
                if task is not None and not task.done(): task.cancel()
            await asyncio.gather(*(task for task in (authenticate, next_event) if task is not None), return_exceptions=True)

    async def respond_login(self, connection_id: str, operation_id: str, interaction_id: str, action: str) -> dict:
        async with self._lock(connection_id):
            self.get_connection_config(connection_id)
            operation = self._snapshots.get(connection_id, {}).get("operation", {})
            waiting = self._consent_waiters.get(connection_id)
            if (operation.get("id") != operation_id or operation.get("status") != "pending"
                or not waiting or waiting[0] != interaction_id or waiting[1].done()):
                raise OfficialAgentError("该登录授权请求已失效。", 409)
            if action not in {"accept", "decline"}: raise OfficialAgentError("无效的授权操作。")
            waiting[1].set_result(action)
            return self.get_connection(connection_id)

    async def _codex_login(self, connection_id: str, operation_id: str, client: Any) -> None:
        result = await client.request("account/login/start", {"type": "chatgpt"})
        login_id = result.get("loginId")
        if not isinstance(login_id, str) or not login_id:
            raise OfficialAgentError("Codex 未返回有效的登录请求。", 502)
        url = _authorization_url(result.get("authUrl"), "codex")
        self._operation(connection_id, operation_id, authorization_url=url, native_login_id=login_id,
            message="在浏览器中完成 OpenAI 登录。")
        completed = False
        try:
            while True:
                event = await client.notifications.get()
                if event.get("method") == "_transport/closed":
                    raise OfficialAgentError("Codex 登录进程已退出，请重新登录。", 502)
                if "id" in event and event.get("method"):
                    await client.respond(event["id"], error={"code": -32601, "message": "Account setup does not execute agent tools"})
                    continue
                if event.get("method") != "account/login/completed":
                    continue
                params = event.get("params") or {}
                if params.get("loginId") != login_id:
                    continue
                if not params.get("success"):
                    raise OfficialAgentError("OpenAI 登录未完成，请重新登录。", 502)
                completed = True
                break
        finally:
            if not completed:
                cancel_task = asyncio.create_task(
                    client.request("account/login/cancel", {"loginId": login_id}, timeout=5)
                )
                try:
                    await asyncio.wait_for(asyncio.shield(cancel_task), timeout=5.0)
                except BaseException:
                    if not cancel_task.done():
                        cancel_task.cancel()
                        with contextlib.suppress(BaseException):
                            await cancel_task

    async def _codex_refresh(self, connection_id: str, client: Any) -> None:
        result = await client.request("account/read", {})
        account = result.get("account")
        if not isinstance(account, dict):
            self._publish(connection_id, auth={"status": "signed_out"}, models=[])
            return
        label = account.get("email") or account.get("name") or ("ChatGPT" if account.get("type") == "chatgpt" else "Codex")
        auth = {"status": "signed_in", "label": redact_secrets(str(label))[:200], "type": account.get("type")}
        models, cursor, seen = [], None, set()
        for _ in range(20):
            response = await client.request("model/list", {"cursor": cursor, "limit": 100})
            for model in response.get("data", []):
                if not isinstance(model, dict):
                    continue
                model_id = model.get("model") or model.get("id")
                if not isinstance(model_id, str) or not model_id or model_id in seen:
                    continue
                seen.add(model_id)
                efforts = [entry.get("reasoningEffort") for entry in model.get("supportedReasoningEfforts", []) if isinstance(entry, dict)]
                default_effort = model.get("defaultReasoningEffort") or model.get("default_reasoning_effort")
                models.append({"id": model_id, "name": model.get("displayName") or model_id,
                    "description": model.get("description") or "", "reasoning_efforts": [e for e in efforts if isinstance(e, str)],
                    **({"default_reasoning_effort": default_effort} if isinstance(default_effort, str) and default_effort else {})})
            next_cursor = response.get("nextCursor")
            if not next_cursor or next_cursor == cursor:
                break
            cursor = next_cursor
        self._publish(connection_id, auth=auth, models=models, error=None)
        try:
            rate_limits = await client.request("account/rateLimits/read", {}, timeout=8)
            from backend.services.official_agent_quotas import parse_codex_quota
            self._set_quota(connection_id, parse_codex_quota(rate_limits, result))
        except Exception:
            pass

    def _antigravity_credential_files(self, connection_id: str) -> list[Path]:
        profile = self.state_dir / "official-agents" / "antigravity" / connection_id
        filenames = ("oauth_creds.json", "google_accounts.json", "mcp-oauth-tokens.json")
        return [
            base / name
            for base in (profile, profile / "antigravity-acp", profile / ".gemini")
            for name in filenames
        ]

    async def _antigravity_refresh(self, connection_id: str, client: Any, spec: dict) -> None:
        initialized = getattr(client, "initialize_result", {}) or {}
        version = str((initialized.get("agentInfo") or {}).get("version", ""))
        numbers = re.match(r"(\d+)\.(\d+)", version)
        if numbers and tuple(map(int, numbers.groups())) < (1, 5):
            raise OfficialAgentError("Antigravity 需要 1.5 或更新版本。", 409)
        has_saved_creds = any(path.is_file() for path in self._antigravity_credential_files(connection_id))
        try:
            await client.request("authenticate", {"methodId": "oauth-personal"}, timeout=15)
            result = await client.request("session/new", {"cwd": spec["cwd"], "mcpServers": []})
        except Exception as exc:
            msg = str(exc).lower()
            is_timeout = isinstance(exc, (TimeoutError, asyncio.TimeoutError))
            if (
                getattr(exc, "code", None) == -32000
                or any(token in msg for token in ("unauthenticated", "auth", "login", "credential", "token", "oauth"))
                or (is_timeout and not has_saved_creds)
            ):
                self._publish(connection_id, auth={"status": "signed_out"}, models=[], error=None)
                return
            raise
        models = self._acp_models(result)
        await self._probe_acp_model_efforts(client, result, models)
        self._publish(connection_id, auth={"status": "signed_in", "label": "Google / Antigravity"},
            models=models, error=None)
        if self._client_factory is None:
            try:
                from backend.services.official_agent_quotas import fetch_antigravity_quota
                quota = await fetch_antigravity_quota(spec)
                self._set_quota(connection_id, quota)
            except Exception:
                pass

    @staticmethod
    async def _probe_acp_model_efforts(client: Any, result: dict, models: list[dict]) -> None:
        session_id = result.get("sessionId")
        if not isinstance(session_id, str) or not session_id.strip():
            return
        config = result.get("configOptions") or []
        model_option = next(
            (o for o in config if isinstance(o, dict) and (o.get("category") == "model" or o.get("id") == "model")),
            None,
        )
        if not model_option or not isinstance(model_option.get("id"), str) or not model_option["id"]:
            return
        current = model_option.get("currentValue")
        model_ids = {m["id"] for m in models}
        if not isinstance(current, str) or current not in model_ids or not (1 < len(models) <= 32):
            return
        from backend.official_agents.reasoning import config_choices
        for model in models:
            if model["id"] == current:
                continue
            try:
                reply = await client.request(
                    "session/set_config_option",
                    {"sessionId": session_id, "configId": model_option["id"], "value": model["id"]},
                    timeout=5,
                )
            except Exception:
                continue
            if not isinstance(reply, dict) or "configOptions" not in reply:
                continue
            reply_config = reply.get("configOptions")
            if not isinstance(reply_config, list):
                continue
            reply_model_opt = next(
                (o for o in reply_config if isinstance(o, dict) and (o.get("category") == "model" or o.get("id") == "model")),
                None,
            )
            if reply_model_opt is not None and reply_model_opt.get("currentValue") != model["id"]:
                continue
            thought = next(
                (o for o in reply_config if isinstance(o, dict) and o.get("category") == "thought_level" and o.get("type") == "select"),
                None,
            )
            efforts = [c["value"] for c in config_choices(thought.get("options"))] if thought else []
            model["reasoning_efforts"] = efforts
            if thought and isinstance(thought.get("currentValue"), str) and thought["currentValue"] in efforts:
                model["default_reasoning_effort"] = thought["currentValue"]
            else:
                model.pop("default_reasoning_effort", None)

    @staticmethod
    def _acp_models(result: dict) -> list[dict]:
        legacy_models = []
        for model in (result.get("models") or {}).get("availableModels", []):
            if isinstance(model, dict) and isinstance(model.get("modelId"), str):
                legacy_models.append({"id": model["modelId"], "name": model.get("name") or model["modelId"],
                    "description": model.get("description") or "", "reasoning_efforts": []})
        config = result.get("configOptions") or []
        config_models = []
        for option in config:
            if not isinstance(option, dict) or not (option.get("category") == "model" or option.get("id") == "model"):
                continue
            def append_options(options):
                for choice in options:
                    if not isinstance(choice, dict):
                        continue
                    if isinstance(choice.get("options"), list):
                        append_options(choice["options"])
                    elif isinstance(choice.get("value"), str):
                        config_models.append({"id": choice["value"], "name": choice.get("name") or choice["value"],
                            "description": choice.get("description") or "", "reasoning_efforts": []})
            append_options(option.get("options") or [])
        from backend.official_agents.reasoning import config_choices
        current = (result.get("models") or {}).get("currentModelId")
        model_option = next(
            (o for o in config if isinstance(o, dict) and (o.get("category") == "model" or o.get("id") == "model")),
            None,
        )
        if model_option:
            current = model_option.get("currentValue")
        config_ids = {m["id"] for m in config_models}
        canonical = (
            bool(config_models)
            and model_option is not None
            and isinstance(model_option.get("currentValue"), str)
            and model_option["currentValue"] in config_ids
        )
        if canonical:
            legacy_descriptions = {m["id"]: m["description"] for m in legacy_models if m["description"]}
            for model in config_models:
                if not model["description"] and model["id"] in legacy_descriptions:
                    model["description"] = legacy_descriptions[model["id"]]
            unique = {model["id"]: model for model in config_models}
        else:
            unique = {model["id"]: model for model in [*legacy_models, *config_models]}
        thought = next(
            (o for o in config if isinstance(o, dict) and o.get("category") == "thought_level" and o.get("type") == "select"),
            None,
        )
        # ACP config is session/model dependent, not a capability for every model.
        if current in unique and thought:
            efforts = [choice["value"] for choice in config_choices(thought.get("options"))]
            unique[current]["reasoning_efforts"] = efforts
            default_effort = thought.get("currentValue")
            if isinstance(default_effort, str) and default_effort in efforts:
                unique[current]["default_reasoning_effort"] = default_effort
        return list(unique.values())

    async def _other_refresh(self, connection_id: str, client: Any, spec: dict | None = None) -> None:
        probe = getattr(client, "probe", None)
        if callable(probe):
            result = await probe()
            auth = result.get("auth", {"status": "unknown"})
            if auth.get("status") not in {"unknown", "signed_in", "signed_out", "error"}:
                raise OfficialAgentError("官方智能体返回了无效的登录状态。", 502)
            public_auth = {"status": auth["status"], **{key: redact_secrets(str(auth[key]))[:500]
                for key in ("label", "message", "type") if auth.get(key)}}
            from backend.official_agents.reasoning import cursor_model_options
            provider = self.get_connection_config(connection_id)["provider"]
            if auth.get("status") == "signed_in" and provider == "claude":
                account_raw = result.get("account_raw")
                if isinstance(account_raw, dict) and account_raw.get("subscriptionType"):
                    from backend.services.official_agent_quotas import _CLAUDE_PLAN_LABELS, _format_plan
                    plan = _format_plan(account_raw.get("subscriptionType"), _CLAUDE_PLAN_LABELS)
                    if plan:
                        public_auth["plan"] = plan
            native_reasoning_supported = provider in {"claude", "muse"}
            public_models = [{"id": str(model["id"])[:500], "name": str(model.get("name") or model["id"])[:500],
                "description": str(model.get("description") or "")[:1000],
                "reasoning_efforts": [str(value)[:100] for value in model.get("reasoning_efforts", []) if isinstance(value, str)]
                    if native_reasoning_supported else [],
                **(cursor_model_options(model) if provider == "cursor" else {})}
                for model in result.get("models", [])[:2000] if isinstance(model, dict) and model.get("id")]
            self._publish(connection_id, auth=public_auth, models=public_models, error=None)
            if public_auth.get("type") in {"relay", "api_key"}:
                if hasattr(self, "_quotas") and isinstance(self._quotas, dict):
                    self._quotas.pop(connection_id, None)
                return
            ingest = getattr(self, "_ingest_probe_quota", None)
            if callable(ingest):
                ingest(connection_id, provider, result)
            return
        row = self.get_connection_config(connection_id)
        if spec is None or PROVIDERS[row["provider"]]["protocol"] != "acp":
            raise OfficialAgentError("该智能体的原生连接组件尚未就绪。", 503)
        try:
            if row["provider"] == "grok":
                await client.request("authenticate", {"methodId": "xai.api_key" if spec["env"].get("XAI_API_KEY") else "cached_token"})
            try:
                result = await client.request("session/new", {"cwd": spec["cwd"], "mcpServers": []})
            except Exception as exc:
                if (
                    getattr(exc, "code", None) == -32000
                    and _is_native_acp(row["provider"])
                    and row.get("auth_method_id")
                    and any(
                        method.get("id") == row["auth_method_id"] and method.get("type") == "agent"
                        for method in self._snapshots.get(connection_id, {}).get("auth_methods", [])
                    )
                ):
                    await client.request("authenticate", {"methodId": row["auth_method_id"]}, timeout=15)
                    result = await client.request("session/new", {"cwd": spec["cwd"], "mcpServers": []})
                else:
                    raise
        except Exception as exc:
            msg = str(exc).lower()
            acp_auth_tokens = (
                "unauthenticated",
                "authentication required",
                "not authenticated",
                "not logged in",
                "login required",
                "please login",
                "please sign in",
                "unauthorized",
                "api key",
                "credential",
                "missing token",
                "auth required",
                "token expired",
            )
            if (
                getattr(exc, "code", None) == -32000
                or (row["provider"] == "grok" and any(token in msg for token in ("unauthenticated", "auth", "login", "token", "credential")))
                or (_is_native_acp(row["provider"]) and any(token in msg for token in acp_auth_tokens))
            ):
                self._publish(connection_id, auth={"status": "signed_out"}, models=[], error=None)
                return
            raise
        # A successful session is usable; ACP does not promise an account or
        # billing identity. Keep account status honest when no auth probe exists.
        models = self._acp_models(result)
        if _is_native_acp(row["provider"]):
            names, _ = self._secret_index(row)
            if names:
                self._check_catalog_owner(self.get_connection_config(connection_id), spec.get("catalog_owner"))
            models = self._catalog(connection_id).filter_and_save(spec, models, names)
            self._publish(connection_id, catalog_owner=spec.get("catalog_owner"))
        self._publish(connection_id, auth={"status": "signed_in" if row["provider"] == "grok" else "unknown"},
            models=models, error=None)

    async def _dedicated_refresh(self, connection_id: str, provider: str) -> None:
        if provider in {"cursor", "muse"}:
            from backend.official_agents import sdk_runtime
            probe = getattr(sdk_runtime, "probe_" + provider)
        elif provider == "opencode":
            from backend.official_agents.opencode_runtime import probe_opencode
            probe = probe_opencode
        elif provider == "claude":
            from backend.official_agents.claude_runtime import probe_claude
            probe = probe_claude
        else:
            from backend.official_agents.pi_runtime import probe_pi
            probe = probe_pi
        result = await probe(await self._setup_spec(connection_id))
        # Reuse the whitelisted publication boundary used by native clients.
        class ProbeResult:
            async def probe(self): return result
        await self._other_refresh(connection_id, ProbeResult())
        if result.get("version"):
            runtime = self._snapshots[connection_id]["runtime"]
            self._publish(connection_id, runtime={**runtime, "version": str(result["version"])[:100]})

    def _ingest_probe_quota(self, connection_id: str, provider: str, result: dict) -> None:
        if not isinstance(result, dict):
            return
        try:
            if provider == "claude":
                from backend.services.official_agent_quotas import parse_claude_quota
                quota = parse_claude_quota(result.get("usage_raw"), result.get("account_raw"))
                self._set_quota(connection_id, quota)
            elif provider == "cursor":
                from backend.services.official_agent_quotas import parse_cursor_quota
                raw = result.get("quota_raw") or {}
                if isinstance(raw, dict):
                    quota = parse_cursor_quota(raw.get("usage"), raw.get("plan"))
                    self._set_quota(connection_id, quota)
        except Exception:
            pass

    async def _fetch_quota_for_connection(self, connection_id: str) -> None:
        try:
            row = self.get_connection_config(connection_id)
        except OfficialAgentError:
            return
        if self._closed or not row.get("enabled"):
            return
        snapshot = self._snapshot(row)
        if not snapshot.get("can_run") or (snapshot.get("auth") or {}).get("status") == "signed_out":
            return
        provider = row["provider"]
        if provider not in _QUOTA_PROVIDERS:
            return
        if provider == "claude" and (snapshot.get("auth") or {}).get("type") in {"relay", "api_key"}:
            return
        quota: dict | None = None
        try:
            async with self._quota_semaphore:
                async with asyncio.timeout(_QUOTA_FETCH_TIMEOUT_SECONDS):
                    spec = await self._setup_spec(connection_id)
                    if provider == "codex":
                        from backend.services.official_agent_quotas import parse_codex_quota
                        if self._client_factory is not None:
                            async with self._client(spec) as client:
                                acc = await client.request("account/read", {}, timeout=6)
                                rl = await client.request("account/rateLimits/read", {}, timeout=8)
                        else:
                            from backend.official_agents.codex_runtime import acquire_codex_session
                            async with acquire_codex_session({**spec, "ephemeral_process": True}) as lease:
                                acc = await lease.client.request("account/read", {}, timeout=6)
                                rl = await lease.client.request("account/rateLimits/read", {}, timeout=8)
                        if isinstance((acc or {}).get("account"), dict):
                            quota = parse_codex_quota(rl, acc)
                    elif provider == "antigravity":
                        from backend.services.official_agent_quotas import fetch_antigravity_quota
                        quota = await fetch_antigravity_quota(spec)
                    elif provider == "claude":
                        from backend.official_agents.claude_runtime import probe_claude
                        from backend.services.official_agent_quotas import parse_claude_quota
                        res = await probe_claude(spec)
                        if (res.get("auth") or {}).get("status") == "signed_in" and (res.get("auth") or {}).get("type") not in {"relay", "api_key"}:
                            quota = parse_claude_quota(res.get("usage_raw"), res.get("account_raw"))
                    elif provider == "cursor":
                        from backend.official_agents.sdk_runtime import probe_cursor
                        from backend.services.official_agent_quotas import parse_cursor_quota
                        res = await probe_cursor(spec)
                        raw = res.get("quota_raw") or {}
                        if (res.get("auth") or {}).get("status") == "signed_in" and isinstance(raw, dict):
                            quota = parse_cursor_quota(raw.get("usage"), raw.get("plan"))
        except Exception:
            return
        try:
            latest_row = self.get_connection_config(connection_id)
        except OfficialAgentError:
            return
        if self._closed or not latest_row.get("enabled"):
            return
        if (self._snapshots.get(connection_id, {}).get("auth") or {}).get("status") == "signed_out":
            return
        self._set_quota(connection_id, quota)

    async def refresh_quota(self, connection_id: str, force: bool = False) -> dict:
        row = self.get_connection_config(connection_id)
        if self._closed or not row.get("enabled"):
            return self.get_connection(connection_id)
        if not force:
            entry = self._quotas.get(connection_id)
            if isinstance(entry, dict) and time.monotonic() < float(entry.get("fresh_until", 0.0)):
                return self.get_connection(connection_id)
        task = self._quota_tasks.get(connection_id)
        if task is None or task.done():
            task = asyncio.create_task(
                self._fetch_quota_for_connection(connection_id),
                name=f"official-agent-quota:{connection_id}",
            )
            self._quota_tasks[connection_id] = task
        try:
            await asyncio.shield(task)
        except Exception:
            pass
        finally:
            if self._quota_tasks.get(connection_id) is task and task.done():
                self._quota_tasks.pop(connection_id, None)
        return self.get_connection(connection_id)

    async def refresh_all_quotas(self, force: bool = False) -> dict:
        if self._closed:
            return self.list_connections()
        rows = self._read()
        ready_ids = [
            row["id"] for row in rows
            if row.get("enabled") and row["provider"] in _QUOTA_PROVIDERS
            and self._snapshot(row).get("can_run")
        ]
        if ready_ids:
            await asyncio.gather(
                *(self.refresh_quota(cid, force=force) for cid in ready_ids),
                return_exceptions=True,
            )
        return self.list_connections()

    async def _antigravity_login(self, connection_id: str, operation_id: str) -> None:
        spec = self.connection_launch_spec(connection_id)
        environment = {key: value for key, value in spec["env"].items() if key not in {"DISPLAY", "WAYLAND_DISPLAY"}}
        child = await asyncio.create_subprocess_exec(spec["command"], *spec["args"], "--login",
            cwd=spec["cwd"], env=environment, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=1024 * 1024,
            start_new_session=os.name != "nt")
        waiter = asyncio.get_running_loop().create_future()
        self._code_waiters[connection_id] = waiter

        async def output():
            prefix = "Open the following link to authenticate the ACP server: "
            while True:
                try:
                    line = await child.stdout.readline()
                except ValueError:
                    # Skip an oversized line chunk instead of aborting login.
                    chunk = await child.stdout.read(65536)
                    if not chunk:
                        break
                    continue
                if not line:
                    break
                value = line.decode("utf-8", errors="replace").strip()
                candidate = value[len(prefix):].strip() if value.startswith(prefix) else value
                if candidate.startswith("https://accounts.google.com/"):
                    url = _authorization_url(candidate, "antigravity")
                    self._operation(connection_id, operation_id, authorization_url=url, requires_code=True,
                        message="在 Google 登录后，将 Antigravity 页面显示的代码粘贴到此处。")

        async def submit():
            code = await waiter
            child.stdin.write((code + "\n").encode())
            await child.stdin.drain()

        async def drain():
            while await child.stderr.read(16384):
                pass

        readers = [asyncio.create_task(output()), asyncio.create_task(submit()), asyncio.create_task(drain())]
        exited = asyncio.create_task(child.wait())
        try:
            while not exited.done():
                done, _ = await asyncio.wait([exited, *[task for task in readers if not task.done()]], return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    if task is not exited:
                        task.result()
            exit_code = await exited
            await readers[0]
            if exit_code != 0:
                raise OfficialAgentError("Google 登录未完成，请重新登录。", 502)
        finally:
            if child.returncode is None:
                if os.name == "nt":
                    child.terminate()
                else:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(child.pid, signal.SIGTERM)
                try:
                    await asyncio.wait_for(child.wait(), 3)
                except asyncio.TimeoutError:
                    if os.name == "nt":
                        with contextlib.suppress(Exception):
                            killer = await asyncio.create_subprocess_exec(
                                "taskkill", "/F", "/T", "/PID", str(child.pid),
                                stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
                            )
                            await asyncio.wait_for(killer.wait(), 3)
                        with contextlib.suppress(ProcessLookupError):
                            child.kill()
                    else:
                        with contextlib.suppress(ProcessLookupError):
                            os.killpg(child.pid, signal.SIGKILL)
                    await child.wait()
            for task in [*readers, exited]:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*readers, exited, return_exceptions=True)

    async def submit_code(self, connection_id: str, operation_id: str, code: str) -> dict:
        async with self._lock(connection_id):
            operation = self.get_connection(connection_id)["connection"].get("operation", {})
            if operation.get("id") != operation_id or operation.get("status") != "pending" or not operation.get("requires_code"):
                raise OfficialAgentError("该登录请求已失效。", 409)
            value = _text(code, "登录代码", limit=8192)
            if value.startswith("https://"):
                parsed = urlsplit(value)
                pending_url = urlsplit(operation.get("authorization_url", ""))
                pending = parse_qs(pending_url.query)
                values = parse_qs(parsed.query)
                if (f"{parsed.scheme}://{parsed.netloc}{parsed.path}" != "https://antigravity.google/oauth-callback"
                    or len(values.get("state", [])) != 1 or values["state"] != pending.get("state")
                    or len(values.get("code", [])) != 1 or not values["code"][0]):
                    raise OfficialAgentError("请粘贴 Antigravity 页面显示的代码或官方回调地址。")
            elif not re.fullmatch(r"[\w./~-]{1,2048}", value, re.ASCII):
                raise OfficialAgentError("请填写有效的登录代码。")
            if not value or any(c.isspace() for c in value):
                raise OfficialAgentError("请填写有效的登录代码。")
            waiter = self._code_waiters.get(connection_id)
            if waiter is None or waiter.done():
                raise OfficialAgentError("该登录请求已失效。", 409)
            waiter.set_result(value)
            self._operation(connection_id, operation_id, requires_code=False, message="正在校验账号和加载模型…")
            return self.get_connection(connection_id)

    async def _cancel_current(self, connection_id: str) -> None:
        task = self._tasks.get(connection_id)
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            operation = self._snapshots.get(connection_id, {}).get("operation", {})
            if operation.get("status") == "pending":
                self._operation(connection_id, operation["id"], status="cancelled", authorization_url=None, requires_code=False)

    async def cancel(self, connection_id: str, operation_id: str) -> dict:
        async with self._lock(connection_id):
            operation = self.get_connection(connection_id)["connection"].get("operation", {})
            if operation.get("id") != operation_id:
                raise OfficialAgentError("该登录请求已失效。", 409)
            await self._cancel_current(connection_id)
            return self.get_connection(connection_id)

    def _clear_antigravity_credentials(self, connection_id: str) -> None:
        for cred_file in self._antigravity_credential_files(connection_id):
            with contextlib.suppress(OSError):
                if cred_file.is_file():
                    cred_file.unlink()

    async def logout(self, connection_id: str) -> dict:
        async with self._lock(connection_id):
            row = self.get_connection_config(connection_id)
            if row["provider"] not in {"codex", "antigravity", "cursor"} and not _is_native_acp(row["provider"]):
                raise OfficialAgentError("请使用该智能体的官方终端退出登录，再刷新连接状态。", 409)
            await self._cancel_current(connection_id)
            await self._stop_sessions(connection_id)
            if row["provider"] == "codex":
                await self._invalidate_codex_pool(connection_id)
            try:
                if row["provider"] == "cursor":
                    from backend.official_agents.sdk_runtime import logout_cursor
                    await logout_cursor(self.connection_launch_spec(connection_id))
                    await self._clear_quota_cache(connection_id)
                    self._publish(connection_id, auth={"status": "signed_out"}, models=[], error=None, operation=None)
                    return self.get_connection(connection_id)
                async with self._client(await self._setup_spec(connection_id)) as client:
                    if row["provider"] == "codex":
                        await client.request("account/logout", {})
                    else:
                        initialized = getattr(client, "initialize_result", {}) or {}
                        supports_native_logout = bool(((initialized.get("agentCapabilities") or {}).get("auth") or {}).get("logout"))
                        if supports_native_logout:
                            try:
                                await client.request("logout", {})
                            except Exception:
                                if row["provider"] != "antigravity":
                                    raise
                                self._clear_antigravity_credentials(connection_id)
                        elif row["provider"] == "antigravity":
                            self._clear_antigravity_credentials(connection_id)
                        else:
                            raise OfficialAgentError("此智能体未声明原生退出登录能力，请按官方说明退出登录。", 409)
            except OfficialAgentError:
                raise
            except Exception as exc:
                raise OfficialAgentError(_safe_message(exc), 502) from exc
            await self._clear_quota_cache(connection_id)
            self._publish(connection_id, auth={"status": "signed_out"}, models=[], error=None, operation=None)
            return self.get_connection(connection_id)

    async def close(self) -> None:
        self._closed = True
        if self._registry is not None:
            await self._registry.close()
        for connection_id in tuple(self._quota_tasks):
            await self._clear_quota_cache(connection_id)
        for connection_id in tuple(self._tasks):
            await self._cancel_current(connection_id)
        for connection_id in tuple(self._sessions):
            await self._stop_sessions(connection_id)


_service: OfficialAgentsService | None = None


def get_official_agents_service() -> OfficialAgentsService:
    global _service
    if _service is None or _service._closed:
        _service = OfficialAgentsService()
    return _service


async def close_official_agents_service() -> None:
    if _service is not None:
        await _service.close()
