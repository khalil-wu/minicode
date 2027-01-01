"""Locale resolution and bilingual user-facing copy for backend API & WS endpoints.

Default locale is ``zh-CN`` when a client does not declare a preference, preserving
backward compatibility for existing callers and tests while allowing ``en-US``
clients (via ``X-MiniCode-Locale``, ``?locale=``, ``Accept-Language``, or WS
session locale) to receive localized responses consistently.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Literal

from fastapi import Request, WebSocket

Locale = Literal["zh-CN", "en-US"]
DEFAULT_LOCALE: Locale = "zh-CN"
LOCALE_HEADER = "x-minicode-locale"

_current_locale: ContextVar[Locale] = ContextVar("minicode_request_locale", default=DEFAULT_LOCALE)


class _SafeFormatDict(dict[str, Any]):
    """Format mapping that turns missing or None placeholders into empty strings."""

    def __missing__(self, key: str) -> str:
        return ""


def _parse_accept_language(raw: str) -> list[tuple[float, int, str]]:
    candidates: list[tuple[float, int, str]] = []
    for index, part in enumerate(raw.split(",")):
        segment = part.strip()
        if not segment:
            continue
        pieces = [piece.strip() for piece in segment.split(";")]
        tag = pieces[0].lower().replace("_", "-")
        if not tag or tag == "*":
            continue
        quality = 1.0
        for param in pieces[1:]:
            if param.lower().startswith("q="):
                try:
                    quality = float(param[2:].strip())
                except ValueError:
                    quality = 0.0
                break
        if quality > 0:
            candidates.append((quality, index, tag))
    candidates.sort(key=lambda item: (-item[0], item[1]))
    return candidates


def normalize_locale(raw: Any, *, default: Locale | None = None) -> Locale | None:
    """Normalize a locale string or Accept-Language header to ``zh-CN`` / ``en-US``."""
    if not isinstance(raw, str):
        return default
    cleaned = raw.strip()
    if not cleaned:
        return default
    for _quality, _index, tag in _parse_accept_language(cleaned):
        if tag == "zh" or tag.startswith("zh-"):
            return "zh-CN"
        if tag == "en" or tag.startswith("en-"):
            return "en-US"
    return default


def _safe_mapping_get(mapping: Any, key: str) -> str | None:
    if mapping is None:
        return None
    getter = getattr(mapping, "get", None)
    if not callable(getter):
        return None
    try:
        value = getter(key)
    except Exception:
        return None
    return value if isinstance(value, str) else None


def resolve_request_locale(
    request: Request | None = None,
    *,
    explicit: str | None = None,
    default: Locale = DEFAULT_LOCALE,
) -> Locale:
    """Resolve the active locale for an HTTP request."""
    for candidate in (
        explicit,
        _safe_mapping_get(getattr(request, "headers", None), LOCALE_HEADER),
        _safe_mapping_get(getattr(request, "query_params", None), "locale"),
        _safe_mapping_get(getattr(request, "headers", None), "accept-language"),
    ):
        resolved = normalize_locale(candidate)
        if resolved is not None:
            return resolved
    return default


def resolve_websocket_locale(
    websocket: WebSocket | None = None,
    *,
    explicit: str | None = None,
    default: Locale = DEFAULT_LOCALE,
) -> Locale:
    """Resolve the active locale for a WebSocket connection."""
    for candidate in (
        explicit,
        _safe_mapping_get(getattr(websocket, "headers", None), LOCALE_HEADER),
        _safe_mapping_get(getattr(websocket, "query_params", None), "locale"),
        _safe_mapping_get(getattr(websocket, "headers", None), "accept-language"),
    ):
        resolved = normalize_locale(candidate)
        if resolved is not None:
            return resolved
    return default


def get_current_locale() -> Locale:
    """Return the locale bound to the current execution context."""
    return _current_locale.get()


def session_locale(session: Any | None) -> Locale:
    """Return the session's UI locale if configured, falling back to context locale."""
    if session is not None:
        raw = getattr(session, "ui_locale", None)
        resolved = normalize_locale(raw)
        if resolved is not None:
            return resolved
    return get_current_locale()


@contextmanager
def bind_locale(locale: str | None) -> Iterator[Locale]:
    """Bind a locale to the current ContextVar scope."""
    resolved = normalize_locale(locale, default=DEFAULT_LOCALE) or DEFAULT_LOCALE
    token = _current_locale.set(resolved)
    try:
        yield resolved
    finally:
        _current_locale.reset(token)


async def bind_request_locale(request: Request) -> AsyncIterator[Locale]:
    """FastAPI router dependency binding the resolved request locale."""
    resolved = resolve_request_locale(request)
    token = _current_locale.set(resolved)
    try:
        yield resolved
    finally:
        _current_locale.reset(token)


# Structured bilingual copy table: code -> (zh-CN, en-US).
# All zh-CN strings are kept byte-for-byte identical to the original copy.
MESSAGES: Mapping[str, tuple[str, str]] = {
    # Voice / dictation API (routes_voice.py)
    "voice.provider_required": (
        "请选择已配置的语音服务商。",
        "Please select a configured voice provider.",
    ),
    "voice.incompatible_messages_api": (
        "此服务使用 Messages 接口，当前不能用于听写。",
        "This provider uses the Messages API and cannot currently be used for dictation.",
    ),
    "voice.provider_not_configured": (
        "请先在模型设置中配置此服务的地址和认证。",
        "Configure this provider's endpoint and credentials in Model Settings first.",
    ),
    "voice.model_required": (
        "请选择服务商，并填写其支持的转录模型。",
        "Select a provider and enter a supported transcription model.",
    ),
    "voice.ready_unverified": (
        "配置已就绪，尚未确认远端转录接口是否可用。",
        "Configuration is ready; remote transcription endpoint availability has not been confirmed yet.",
    ),
    "voice.last_check_ok": (
        "最近一次听写成功。",
        "Last dictation succeeded.",
    ),
    "voice.last_check_failed": (
        "最近一次听写未成功。",
        "Last dictation did not succeed.",
    ),
    "voice.custom_provider_label": (
        "自定义服务",
        "Custom provider",
    ),
    "voice.empty_recording": (
        "录音没有音频内容。",
        "The recording contains no audio data.",
    ),
    "voice.recording_not_found_recent": (
        "录音已被删除或不在最近 20 条记录中。",
        "This recording has been deleted or is no longer in the 20 most recent items.",
    ),
    "voice.recording_deleted": (
        "录音已被删除。",
        "This recording has already been deleted.",
    ),
    "voice.endpoint_changed": (
        "听写服务地址已变化，请确认配置后重试。",
        "The dictation service endpoint has changed. Confirm your configuration and try again.",
    ),
    "voice.recording_transcribing": (
        "这段录音正在转录。",
        "This recording is already being transcribed.",
    ),
    # Chat / import / attachment API (routes_chat.py)
    "chat.workspace_untrusted": (
        "目标项目尚未受信任。",
        "The target project is not trusted yet.",
    ),
    "chat.import_too_large": (
        "会话导入文件不能超过 25 MiB。",
        "Conversation import files cannot exceed 25 MiB.",
    ),
    "chat.import_invalid_json": (
        "会话文件不是有效 JSON：{error}",
        "Conversation file is not valid JSON: {error}",
    ),
    "chat.import_storage_failed": (
        "会话导入未完成：附件或工件存储读写失败，请查看诊断记录后重试。",
        "Conversation import did not finish: failed to read or write attachment or artifact storage. Check the diagnostics log and try again.",
    ),
    "chat.resources_storage_failed": (
        "附件列表存储读取失败（{error_type}）。",
        "Failed to read attachment list storage ({error_type}).",
    ),
    "chat.attachment_storage_failed": (
        "附件存储读取失败（{error_type}）。原文件尚未删除。",
        "Failed to read attachment storage ({error_type}). The original file has not been deleted.",
    ),
    # Settings / LLM / Git / Thread Metadata API
    "settings.memory_save_failed": (
        "无法保存记忆设置：{error}",
        "Could not save memory settings: {error}",
    ),
    "settings.llm_storage_unavailable": (
        "无法访问模型设置或凭据存储。请确认可用后重试。",
        "Model settings or credential storage is unavailable. Check access and try again.",
    ),
    "settings.llm_invalid": (
        "模型设置格式无效。请检查输入后重试。",
        "Invalid model settings. Check your input and try again.",
    ),
    "settings.llm_rollback_failed": (
        "无法完整恢复模型设置。请检查已保存的配置后重试。",
        "Model settings could not be fully restored. Check the saved configuration before retrying.",
    ),
    "settings.feature_flags_save_failed": (
        "无法保存功能开关：{error}",
        "Could not save feature flags: {error}",
    ),
    "settings.personalization_read_failed": (
        "无法读取自定义指令：{error}",
        "Could not read custom instructions: {error}",
    ),
    "settings.personalization_save_failed": (
        "无法保存自定义指令：{error}",
        "Could not save custom instructions: {error}",
    ),
    "settings.git_save_failed": (
        "无法保存 Git 偏好：{error}",
        "Could not save Git preferences: {error}",
    ),
    "thread_metadata.save_failed": (
        "无法保存会话资源：{error}",
        "Could not save conversation resources: {error}",
    ),
    # GitHub API (routes_github.py)
    "github.status_failed": (
        "暂时无法读取 GitHub 连接状态，请重试。",
        "Could not read GitHub connection status right now. Please try again.",
    ),
    "github.cli_unavailable": (
        "GitHub 连接组件尚未就绪，请重新打开 MiniCode。",
        "GitHub connection component is not ready yet. Please reopen MiniCode.",
    ),
    "github.login_failed": (
        "GitHub 连接未完成，请重试。",
        "GitHub connection did not finish. Please try again.",
    ),
    # Agents / Official Agents API
    "agents.editor_disabled": (
        "智能体编辑器功能已禁用。",
        "Agent editor is disabled.",
    ),
    "official_agents.account_unavailable": (
        "当前聊天的官方智能体账号不可用，请在模型与账号中检查连接。",
        "The official agent account for this chat is unavailable. Check the connection in Models & Accounts.",
    ),
    # Sandbox status API (routes_health.py)
    "sandbox.windows_proxy_setup_required": (
        "Windows 代理网络需要显式初始化。",
        "Windows proxy network requires explicit initialization.",
    ),
    "sandbox.ready": (
        "受限命令执行环境已就绪。",
        "Restricted command execution environment is ready.",
    ),
    "sandbox.windows_initialized_restricted": (
        "Windows 执行环境已初始化，当前策略仍受限制。",
        "Windows execution environment is initialized, but the current policy remains restricted.",
    ),
    "sandbox.windows_setup_required": (
        "需要初始化 Windows 命令执行环境。",
        "Windows command execution environment requires initialization.",
    ),
    "sandbox.windows_component_missing": (
        "Windows 隔离组件尚未安装。",
        "Windows isolation component is not installed yet.",
    ),
    "sandbox.unavailable": (
        "当前系统没有可用的受限命令执行环境。",
        "No restricted command execution environment is available on this system.",
    ),
    # WebSocket conversation / archive / delete / compaction / fork handlers
    "ws.official_agent_requires_local_workspace": (
        "官方智能体需要在本机工作目录中新建对话。",
        "Official agents require creating a new chat in a local workspace directory.",
    ),
    "ws.archive.tasks_exiting": (
        "本会话的任务仍在退出，归档尚未完成，请稍后重试。",
        "Tasks in this conversation are still exiting. Archiving did not finish; please try again shortly.",
    ),
    "ws.archive.tasks_active": (
        "本会话仍有执行任务，归档尚未完成，请稍后重试。",
        "This conversation still has active tasks. Archiving did not finish; please try again shortly.",
    ),
    "ws.archive.resources_exiting": (
        "本会话的终端或关联进程仍在退出，归档尚未完成，请稍后重试。",
        "Terminals or related processes for this conversation are still exiting. Archiving did not finish; please try again shortly.",
    ),
    "ws.archive.client_terminal_exiting": (
        "本地终端仍在退出，归档尚未完成。",
        "Local terminals are still exiting. Archiving did not finish.",
    ),
    "ws.archive.mcp_app_exiting": (
        "本会话的应用视图或请求仍在退出，归档尚未完成，请稍后重试。",
        "App views or requests for this conversation are still exiting. Archiving did not finish; please try again shortly.",
    ),
    "ws.archive.completed_resync_needed": (
        "会话已归档，部分窗口需要重新同步。",
        "Conversation archived. Some windows need to resync.",
    ),
    "ws.archive.completed": (
        "会话已归档。",
        "Conversation archived.",
    ),
    "ws.delete.failed_retained": (
        "会话删除失败，原会话已保留，可稍后重试。",
        "Failed to delete the conversation. The original conversation was kept; you can try again later.",
    ),
    "ws.compaction.running": (
        "正在压缩上下文。",
        "Compacting context.",
    ),
    "ws.compaction.cancelled": (
        "上下文压缩已取消。",
        "Context compaction was cancelled.",
    ),
    "ws.compaction.official_managed": (
        "此聊天的上下文由官方智能体管理，当前连接不支持手动压缩。",
        "The official agent manages this chat's context. This connection does not support manual compaction.",
    ),
    "ws.compaction.official_focus": (
        "官方智能体不支持带自定义指令的压缩，请使用 /compact。",
        "This agent does not support custom compaction instructions. Use /compact on its own.",
    ),
    "ws.compaction.official_failed": (
        "官方智能体未能压缩此聊天。请检查连接后重试。",
        "The official agent could not compact this chat. Check the connection and try again.",
    ),
    "ws.compaction.owner_unavailable": (
        "无法确认此聊天的账号，已停止压缩。请检查账号连接后重试。",
        "Could not verify the account for this chat. Compaction stopped. Check the account connection and try again.",
    ),
    "ws.compaction.failed": (
        "上下文压缩失败：{error}",
        "Context compaction failed: {error}",
    ),
    "ws.fork.branch_title": (
        "{title} · 分支",
        "{title} · Branch",
    ),
    # WebSocket misc / mcp / preview / dispatcher / agent_runner handlers
    "ws.steer.official_agent_unsupported": (
        "当前官方智能体会话不支持中途引导，消息已保留在排队队列中。",
        "This official agent session does not support mid-turn steering; your message remains in the queue.",
    ),
    "ws.llm.official_agent_forbids_api_provider": (
        "当前聊天使用官方智能体，不能应用 API 供应商；请新建 API 对话。",
        "This chat uses an official agent and cannot apply an API provider. Start a new API chat instead.",
    ),
    "ws.provider_runtime_unavailable": (
        "当前会话没有可用的 provider runtime",
        "No provider runtime is available for the current session.",
    ),
    "ws.preview.http_not_ready": (
        "进程已启动，HTTP 检测尚未通过。",
        "The process started, but the HTTP readiness check has not passed yet.",
    ),
    "ws.native_command.unconfirmed": (
        "本地命令完成结果尚未确认，输入已保留。",
        "The local command outcome could not be confirmed; your input was kept.",
    ),
    "ws.subagent.status_cancelled": (
        "{name}已停止",
        "{name} stopped",
    ),
    "ws.subagent.status_partial": (
        "{name}部分完成",
        "{name} partially completed",
    ),
    "ws.subagent.status_failed": (
        "{name}失败",
        "{name} failed",
    ),
    "ws.subagent.status_completed": (
        "{name}已完成",
        "{name} completed",
    ),
}


def t_api(code: str, *, locale: str | None = None, **kwargs: Any) -> str:
    """Look up and safely format a localized backend API/WS message."""
    entry = MESSAGES.get(code)
    if entry is None:
        return code
    active_locale = normalize_locale(locale) if locale is not None else None
    resolved_locale = active_locale or get_current_locale()
    template = entry[1] if resolved_locale == "en-US" else entry[0]
    if not kwargs and "{" not in template:
        return template
    safe_values = _SafeFormatDict({key: ("" if value is None else value) for key, value in kwargs.items()})
    return template.format_map(safe_values)
