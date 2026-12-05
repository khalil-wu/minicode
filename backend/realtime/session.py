"""Bind Source realtime commands to the existing thread and query consumers."""
from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import datetime, timezone

from backend.agent.message import AgentEvent, UserCommand
from backend.agent.turn_input import RealtimeDelegationCommand
from backend.config import load_config
from backend.realtime.protocol import Start, handoff_delegation_fragment
from backend.realtime.runtime import RealtimeRuntime
from backend.realtime.transport import RealtimeConfig


def project_capabilities(session, conversation_id: str, *, config=None, model_selection=None) -> dict:
    """Describe the thread's endpoint configuration without resolving startup auth."""
    from backend.services.llm_config_service import llm_model_updated_payload

    resolver = getattr(session, "_model_runtime_for_conversation", None)
    runtime = resolver(conversation_id) if callable(resolver) else None
    if model_selection is None:
        conversation = session.conversation_repo.get_conversation_summary(conversation_id) if conversation_id else None
        workspace = session.session_lifecycle.workspace_root_for_conversation(conversation)
        config = load_config(cwd=workspace, resolve_credentials=False)
        selection = conversation.model_selection if conversation is not None else {}
        provider = selection.get("provider", config.llm.provider)
        model = selection.get("model", config.llm.model)
        metadata = runtime.provider_payload(provider, model) if runtime is not None else None
        settings = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
        model_selection = llm_model_updated_payload(provider=provider, selected_model=model, available_models=[],
            workspace_root=workspace, settings_data=settings, provider_metadata=metadata,
            models_source="unavailable" if provider not in {"openai", "anthropic", "custom"} and not metadata else "")
    provider = model_selection["provider"]
    settings = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
    aws_provider_getter = getattr(runtime, "_provider_aws_config", None) if runtime is not None else None
    aws = (aws_provider_getter(provider) if callable(aws_provider_getter)
        else (settings.get("llm") or {}).get(provider, {}).get("aws"))
    llm = replace(config.llm, provider=provider, base_url=model_selection.get("base_url", ""),
        wire_api=model_selection.get("wire_api", ""), aws=aws, api_key="", default_headers=())
    return _realtime_config(config, llm,
        configured_provider=model_selection.get("models_source", "") != "unavailable").capabilities()


def capture_config(session, conversation_id: str) -> RealtimeConfig:
    """Capture the original thread's provider and credentials for an actual start."""
    conversation = session.conversation_repo.get_conversation_summary(conversation_id) if conversation_id else None
    workspace = session.session_lifecycle.workspace_root_for_conversation(conversation)
    config = load_config(cwd=workspace)
    llm = config.llm
    runtime = session._model_runtime_for_conversation(conversation_id)
    selection = conversation.model_selection if conversation is not None else {}
    provider = selection.get("provider", llm.provider)
    model = selection.get("model", llm.model)
    configured_provider = bool(llm.api_key or llm.default_headers)
    if runtime is not None:
        available = runtime.get_provider(provider)
        configured_provider = available.configured if available is not None else False
        definition = runtime.get_model(provider, model) if model else None
        if definition is not None:
            spec = runtime.resolve_adapter_spec(provider, model)
            wire = {"openai-responses": "responses", "openai-completions": "chat", "anthropic-messages": "anthropic"}[spec.api]
            llm = replace(llm, provider=provider, model=model, base_url=spec.base_url,
                api_key=spec.api_key, default_headers=tuple(spec.headers.items()), auth_header=spec.auth_header,
                proxy_mode=spec.proxy_mode, aws=spec.aws, wire_api=wire)
    if provider != llm.provider:
        raise ValueError("The realtime thread's selected provider is unavailable")
    return _realtime_config(config, llm, configured_provider=configured_provider)


def _realtime_config(config, llm, *, configured_provider: bool) -> RealtimeConfig:
    settings = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
    realtime = settings.get("realtime", {})
    enabled = config.feature_flags.enabled("realtime_conversation", True)
    headers = dict(llm.default_headers)
    if llm.api_key and not any(key.lower() == "authorization" for key in headers):
        headers["Authorization"] = "Bearer " + llm.api_key
    explicit_endpoint = settings.get("experimental_realtime_ws_base_url")
    base_url = explicit_endpoint or llm.base_url
    configured = bool(base_url and (explicit_endpoint or llm.wire_api in {"chat", "responses"})
        and (configured_provider or explicit_endpoint))
    if llm.aws is not None and not explicit_endpoint:
        configured = False
    audio_cfg = getattr(config, "audio", None)
    return RealtimeConfig(base_url=base_url, headers=headers, proxy_mode=llm.proxy_mode,
        version=realtime.get("version", "v2"), model=settings.get("experimental_realtime_ws_model"),
        voice=realtime.get("voice"), session_type=realtime.get("type", "conversational"),
        call_base_url=settings.get("experimental_realtime_webrtc_call_base_url") or llm.base_url, enabled=enabled,
        prompt=settings.get("experimental_realtime_ws_backend_prompt") or "", configured=configured,
        startup_context=settings.get("experimental_realtime_ws_startup_context"),
        start_instructions=settings.get("experimental_realtime_start_instructions"), network_policy=config.application_network_policy,
        audio_microphone=getattr(audio_cfg, "microphone", None),
        audio_speaker=getattr(audio_cfg, "speaker", None),
        audio_microphone_channel=getattr(audio_cfg, "microphone_channel", None))


def thread_runtime(session, conversation_id: str):
    if session.ws_manager is None:
        raise ValueError("thread realtime requires a thread-owned execution manager")
    return session.ws_manager.execution_contexts.thread_runtime(session.conversation_repo.store_instance_id(), conversation_id)


STARTUP_CONTEXT_HEADER = (
    "Startup context from Codex.\n"
    "This is background context about recent work and machine/workspace layout. "
    "It may be incomplete or stale. Use it to inform responses, and do not repeat it back unless relevant."
)
STARTUP_CONTEXT_OPEN_TAG = "<startup_context>"
STARTUP_CONTEXT_CLOSE_TAG = "</startup_context>"
CURRENT_THREAD_SECTION_TOKEN_BUDGET = 1_200
RECENT_WORK_SECTION_TOKEN_BUDGET = 2_200
WORKSPACE_SECTION_TOKEN_BUDGET = 1_600
NOTES_SECTION_TOKEN_BUDGET = 300
REALTIME_TURN_TOKEN_BUDGET = 300
MAX_RECENT_THREADS = 40
MAX_RECENT_WORK_GROUPS = 8
MAX_CURRENT_CWD_ASKS = 8
MAX_OTHER_CWD_ASKS = 5
MAX_ASK_CHARS = 240
TREE_MAX_DEPTH = 2
DIR_ENTRY_LIMIT = 20
APPROX_BYTES_PER_TOKEN = 4
NOISY_DIR_NAMES = frozenset({
    ".git",
    ".next",
    ".pytest_cache",
    ".ruff_cache",
    "__pycache__",
    "build",
    "dist",
    "node_modules",
    "out",
    "target",
})
_CONTEXTUAL_USER_PREFIXES = (
    "<environment_context>",
    "<permissions instructions>",
    "<user_instructions>",
    "<user_shell_command>",
    "<side_conversation>",
    "<startup_context>",
    "<rollout_budget>",
    "<collaboration_mode>",
    "<realtime_conversation>",
    "<turn_aborted>",
    "<subagent_notification>",
    "<subagent_mailbox>",
    "<hook_context>",
    "<memory>",
    "<skill>",
    "<AGENTS.md>",
    "# AGENTS.md instructions",
    "AGENTS.md instructions",
    "Base directory for this skill:",
    "Side conversation boundary.",
)
_CONTEXTUAL_CONTENT_KINDS = frozenset({
    "environment_context",
    "user_instructions",
    "shell.user_command",
    "side_conversation.policy",
    "side_conversation.boundary",
    "rollout_budget.remaining_tokens",
    "realtime_conversation",
    "additional_context",
    "hook_context",
    "memory_summary",
    "subagent_notification",
    "message_board_notification",
})


def _approx_token_count(text: str) -> int:
    raw_bytes = len(text.encode("utf-8", errors="replace"))
    return (raw_bytes + APPROX_BYTES_PER_TOKEN - 1) // APPROX_BYTES_PER_TOKEN


def _truncate_realtime_text_to_token_budget(text: str, budget_tokens: int) -> str:
    if budget_tokens <= 0 or not text:
        return ""
    if _approx_token_count(text) <= budget_tokens:
        return text
    max_bytes = budget_tokens * APPROX_BYTES_PER_TOKEN
    marker = "\n...[truncated]..."
    marker_bytes = len(marker.encode("utf-8"))
    if max_bytes <= marker_bytes:
        raw = text.encode("utf-8", errors="replace")[:max_bytes]
        return raw.decode("utf-8", errors="ignore")
    keep_bytes = max_bytes - marker_bytes
    head_bytes = keep_bytes // 2
    tail_bytes = keep_bytes - head_bytes
    encoded = text.encode("utf-8", errors="replace")
    head = encoded[:head_bytes].decode("utf-8", errors="ignore")
    tail = encoded[-tail_bytes:].decode("utf-8", errors="ignore") if tail_bytes > 0 else ""
    candidate = f"{head}{marker}{tail}"
    while _approx_token_count(candidate) > budget_tokens and keep_bytes > 0:
        keep_bytes = max(0, keep_bytes - APPROX_BYTES_PER_TOKEN)
        head_bytes = keep_bytes // 2
        tail_bytes = keep_bytes - head_bytes
        head = encoded[:head_bytes].decode("utf-8", errors="ignore")
        tail = encoded[-tail_bytes:].decode("utf-8", errors="ignore") if tail_bytes > 0 else ""
        candidate = f"{head}{marker}{tail}" if keep_bytes > 0 else ""
    return candidate


def _extract_message_text(message: dict) -> str:
    content = message.get("content", "")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str) and item.strip():
                parts.append(item.strip())
            elif isinstance(item, dict):
                item_type = str(item.get("type") or "").strip().lower()
                if item_type in {"text", "input_text", "output_text", ""}:
                    txt = item.get("text")
                    if isinstance(txt, str) and txt.strip():
                        parts.append(txt.strip())
        return "\n".join(parts).strip()
    return ""


def _is_contextual_user_message(message: dict, text: str) -> bool:
    kind = str(message.get("content_kind") or "").strip().lower()
    if kind and (kind in _CONTEXTUAL_CONTENT_KINDS or kind.startswith(("contextual.", "hook.", "system."))):
        return True
    if message.get("is_contextual") or message.get("synthetic") or message.get("contextual"):
        return True
    stripped = text.lstrip()
    for prefix in _CONTEXTUAL_USER_PREFIXES:
        if stripped.startswith(prefix):
            return True
    return False


def _build_current_thread_section(history: list) -> str | None:
    turns: list[tuple[list[str], list[str]]] = []
    current_user: list[str] = []
    current_assistant: list[str] = []

    for message in history:
        if not isinstance(message, dict):
            continue
        role = str(message.get("role") or "").strip().lower()
        if role == "user":
            text = _extract_message_text(message)
            if not text or _is_contextual_user_message(message, text):
                continue
            if current_user or current_assistant:
                turns.append((current_user, current_assistant))
                current_user = []
                current_assistant = []
            current_user.append(text)
        elif role == "assistant":
            text = _extract_message_text(message)
            if not text:
                continue
            if not current_user and not current_assistant:
                continue
            current_assistant.append(text)
        elif role == "agent_message":
            text = _extract_message_text(message)
            if not text or (not current_user and not current_assistant):
                continue
            author = str(message.get("author") or "agent").strip()
            current_assistant.append(f"Agent message from {author}:\n{text}")
        # Strictly ignore developer, system, tool, function_call_output, and other noise roles.

    if current_user or current_assistant:
        turns.append((current_user, current_assistant))

    if not turns:
        return None

    lines = [
        "Most recent user/assistant turns from this exact thread. Use them for continuity when responding."
    ]
    remaining_budget = max(
        0, CURRENT_THREAD_SECTION_TOKEN_BUDGET - _approx_token_count("\n".join(lines))
    )
    retained_turn_count = 0

    for index, (user_messages, assistant_messages) in enumerate(reversed(turns)):
        if remaining_budget <= 0:
            break
        turn_lines: list[str] = [
            "### Latest turn" if index == 0 else f"### Previous turn {index}"
        ]
        if user_messages:
            turn_lines.append("User:")
            turn_lines.append("\n\n".join(user_messages))
        if assistant_messages:
            turn_lines.append("")
            turn_lines.append("Assistant:")
            turn_lines.append("\n\n".join(assistant_messages))
        turn_budget = min(REALTIME_TURN_TOKEN_BUDGET, remaining_budget)
        turn_text = _truncate_realtime_text_to_token_budget("\n".join(turn_lines), turn_budget)
        turn_tokens = _approx_token_count(turn_text)
        if turn_tokens <= 0:
            continue
        lines.append("")
        lines.append(turn_text)
        remaining_budget = max(0, remaining_budget - turn_tokens)
        retained_turn_count += 1

    return "\n".join(lines) if retained_turn_count > 0 else None


def _resolve_git_root(path_like) -> "Path | None":
    from pathlib import Path

    if not path_like:
        return None
    try:
        current = Path(path_like).expanduser().resolve()
    except OSError:
        return None
    if current.is_file():
        current = current.parent
    for candidate in (current, *current.parents):
        if (candidate / ".git").exists():
            return candidate
    return None


def _is_noisy_name(name: str) -> bool:
    return name.startswith(".") or name in NOISY_DIR_NAMES


def _collect_tree_lines(directory, depth: int, lines: list[str]) -> None:
    if depth >= TREE_MAX_DEPTH:
        return
    try:
        raw_entries = list(directory.iterdir())
    except OSError:
        return
    entries = [entry for entry in raw_entries if not _is_noisy_name(entry.name)]

    def _sort_key(entry):
        try:
            is_dir = entry.is_dir()
        except OSError:
            is_dir = False
        return (not is_dir, entry.name)

    entries.sort(key=_sort_key)
    total_entries = len(entries)
    indent = "  " * depth
    for entry in entries[:DIR_ENTRY_LIMIT]:
        try:
            is_dir = entry.is_dir()
        except OSError:
            continue
        suffix = "/" if is_dir else ""
        lines.append(f"{indent}- {entry.name}{suffix}")
        if is_dir:
            _collect_tree_lines(entry, depth + 1, lines)
    if total_entries > DIR_ENTRY_LIMIT:
        lines.append(f"{indent}- ... {total_entries - DIR_ENTRY_LIMIT} more entries")


def _render_tree(root) -> list[str] | None:
    if root is None:
        return None
    try:
        if not root.is_dir():
            return None
    except OSError:
        return None
    lines: list[str] = []
    _collect_tree_lines(root, 0, lines)
    return lines if lines else None


def _build_workspace_section(cwd_path, user_root=None) -> str | None:
    from pathlib import Path

    if cwd_path is None:
        return None
    try:
        cwd = Path(cwd_path).expanduser().resolve()
    except OSError:
        return None
    if not cwd.exists():
        return None
    git_root = _resolve_git_root(cwd)
    resolved_user_root = None
    if user_root is not None:
        try:
            resolved_user_root = Path(user_root).expanduser().resolve()
        except OSError:
            resolved_user_root = None

    cwd_tree = _render_tree(cwd)
    git_root_tree = (
        _render_tree(git_root)
        if git_root is not None and git_root != cwd
        else None
    )
    user_root_tree = (
        _render_tree(resolved_user_root)
        if (
            resolved_user_root is not None
            and resolved_user_root != cwd
            and (git_root is None or git_root != resolved_user_root)
        )
        else None
    )
    if cwd_tree is None and git_root is None and user_root_tree is None:
        return None

    lines = [
        f"Current working directory: {cwd}",
        f"Working directory name: {cwd.name or str(cwd)}",
    ]
    if git_root is not None:
        lines.append(f"Git root: {git_root}")
        lines.append(f"Git project: {git_root.name or str(git_root)}")
    if resolved_user_root is not None:
        lines.append(f"User root: {resolved_user_root}")
    if cwd_tree:
        lines.append("")
        lines.append("Working directory tree:")
        lines.extend(cwd_tree)
    if git_root_tree:
        lines.append("")
        lines.append("Git root tree:")
        lines.extend(git_root_tree)
    if user_root_tree:
        lines.append("")
        lines.append("User root tree:")
        lines.extend(user_root_tree)
    return "\n".join(lines)


def _thread_updated_key(entry) -> str:
    raw = (
        entry.get("updated_at")
        if isinstance(entry, dict)
        else getattr(entry, "updated_at", None)
    )
    if isinstance(raw, (int, float)):
        return datetime.fromtimestamp(raw, tz=timezone.utc).isoformat()
    return str(raw or "")


def _thread_cwd_path(entry):
    from pathlib import Path

    raw = None
    if isinstance(entry, dict):
        raw = entry.get("execution_cwd") or entry.get("worktree_path") or entry.get("workspace_root") or entry.get("cwd")
    else:
        raw = (
            getattr(entry, "execution_cwd", None)
            or getattr(entry, "worktree_path", None)
            or getattr(entry, "workspace_root", None)
            or getattr(entry, "cwd", None)
        )
    if not raw:
        return None
    try:
        return Path(str(raw)).expanduser().resolve()
    except OSError:
        return Path(str(raw))


def _thread_first_ask(entry) -> str:
    if isinstance(entry, dict):
        raw = entry.get("first_user_message") or entry.get("preview") or entry.get("title") or ""
    else:
        raw = (
            getattr(entry, "first_user_message", None)
            or getattr(entry, "preview", None)
            or getattr(entry, "title", None)
            or ""
        )
    return " ".join(str(raw or "").split())


def _thread_git_branch(entry) -> str:
    if isinstance(entry, dict):
        git_info = entry.get("git_info")
        branch = (git_info.get("branch") if isinstance(git_info, dict) else None) or entry.get("git_branch") or ""
    else:
        git_info = getattr(entry, "git_info", None)
        branch = (
            (git_info.get("branch") if isinstance(git_info, dict) else getattr(git_info, "branch", None))
            or getattr(entry, "git_branch", None)
            or ""
        )
    return str(branch or "").strip()


def _build_recent_work_section(cwd_path, recent_threads: list) -> str | None:
    from pathlib import Path

    if not recent_threads:
        return None

    filtered = []
    for entry in recent_threads:
        archived = entry.get("archived", False) if isinstance(entry, dict) else getattr(entry, "archived", False)
        if archived:
            continue
        filtered.append(entry)
    filtered.sort(key=_thread_updated_key, reverse=True)
    bounded = filtered[:MAX_RECENT_THREADS]

    groups: dict[Path, list] = {}
    group_is_git: dict[Path, bool] = {}
    for entry in bounded:
        entry_cwd = _thread_cwd_path(entry)
        if entry_cwd is None:
            continue
        git_root = _resolve_git_root(entry_cwd)
        group_key = git_root if git_root is not None else entry_cwd
        groups.setdefault(group_key, []).append(entry)
        if git_root is not None:
            group_is_git[group_key] = True

    if not groups:
        return None

    current_group = None
    if cwd_path is not None:
        try:
            resolved_cwd = Path(cwd_path).expanduser().resolve()
        except OSError:
            resolved_cwd = Path(str(cwd_path))
        current_group = _resolve_git_root(resolved_cwd) or resolved_cwd

    def _group_sort_key(item):
        group_path, entries = item
        latest_ts = max((_thread_updated_key(e) for e in entries), default="")
        is_not_current = 0 if (current_group is not None and group_path == current_group) else 1
        return (is_not_current, latest_ts)

    # Sort: active project group first, then by latest activity descending, then path asc.
    sorted_groups = sorted(
        groups.items(),
        key=lambda item: (
            0 if (current_group is not None and item[0] == current_group) else 1,
            # Invert timestamp via separate sort stability below
            str(item[0]),
        ),
    )
    sorted_groups.sort(
        key=lambda item: max((_thread_updated_key(e) for e in item[1]), default=""),
        reverse=True,
    )
    sorted_groups.sort(
        key=lambda item: 0 if (current_group is not None and item[0] == current_group) else 1
    )

    sections: list[str] = []
    for group_path, entries in sorted_groups[:MAX_RECENT_WORK_GROUPS]:
        entries_sorted = sorted(entries, key=_thread_updated_key, reverse=True)
        latest = entries_sorted[0]
        label = (
            f"### Git repo: {group_path}"
            if group_is_git.get(group_path)
            else f"### Directory: {group_path}"
        )
        lines = [
            label,
            f"Recent sessions: {len(entries_sorted)}",
            f"Latest activity: {_thread_updated_key(latest)}",
        ]
        branch = _thread_git_branch(latest)
        if branch:
            lines.append(f"Latest branch: {branch}")
        lines.append("")
        lines.append("User asks:")

        seen: set[str] = set()
        max_asks = (
            MAX_CURRENT_CWD_ASKS
            if (current_group is not None and group_path == current_group)
            else MAX_OTHER_CWD_ASKS
        )
        for entry in entries_sorted:
            ask = _thread_first_ask(entry)
            entry_cwd = _thread_cwd_path(entry)
            dedupe_key = f"{entry_cwd}:{ask}"
            if not ask or dedupe_key in seen:
                continue
            seen.add(dedupe_key)
            if len(ask) > MAX_ASK_CHARS:
                ask = ask[: MAX_ASK_CHARS - 3] + "..."
            lines.append(f"- {entry_cwd}: {ask}")
            if len(seen) >= max_asks:
                break
        if len(lines) > 5:
            sections.append("\n".join(lines))

    return "\n\n".join(sections) if sections else None


def _format_startup_section(title: str, body: str | None, budget_tokens: int) -> str | None:
    if not body:
        return None
    trimmed = body.strip()
    if not trimmed:
        return None
    heading = f"## {title}\n"
    body_budget = max(0, budget_tokens - _approx_token_count(heading))
    if body_budget <= 0:
        return None
    truncated = _truncate_realtime_text_to_token_budget(trimmed, body_budget)
    if not truncated:
        return None
    return f"{heading}{truncated}"


def startup_context(
    conversation,
    *,
    repository=None,
    workspace_root=None,
    user_root=None,
    recent_threads: list | None = None,
) -> str:
    """Build structured `<startup_context>` mirroring `codex-rs/core/src/realtime_context.rs`.

    Allocates four independent token-budgeted sections:
    1. Current Thread (1,200 tok) — user/assistant turns only, filtering contextual/tool/developer noise
    2. Recent Work (2,200 tok) — up to 40 recent non-archived threads across <=8 Git root groups (active first)
    3. Machine / Workspace Map (1,600 tok) — depth-2 directory tree excluding noisy directories
    4. Notes (300 tok)
    """
    from pathlib import Path

    snapshot = getattr(conversation, "context_snapshot", None) if conversation is not None else None
    history = snapshot.get("history", []) if isinstance(snapshot, dict) else []
    current_thread_section = _build_current_thread_section(list(history) if isinstance(history, list) else [])

    cwd = (
        workspace_root
        or (getattr(conversation, "execution_cwd", None) if conversation is not None else None)
        or (getattr(conversation, "worktree_path", None) if conversation is not None else None)
        or (getattr(conversation, "workspace_root", None) if conversation is not None else None)
    )
    threads_source = recent_threads
    if threads_source is None and repository is not None:
        list_fn = getattr(repository, "list_conversations", None)
        if callable(list_fn):
            try:
                threads_source = list(list_fn())
            except Exception:
                threads_source = []
    recent_work_section = _build_recent_work_section(cwd, list(threads_source or []))

    resolved_user_root = user_root
    if resolved_user_root is None and cwd is not None:
        try:
            resolved_user_root = Path.home()
        except Exception:
            resolved_user_root = None
    workspace_section = _build_workspace_section(cwd, resolved_user_root)

    if (
        current_thread_section is None
        and recent_work_section is None
        and workspace_section is None
    ):
        return ""

    parts = [STARTUP_CONTEXT_HEADER]
    for title, body, budget in (
        ("Current Thread", current_thread_section, CURRENT_THREAD_SECTION_TOKEN_BUDGET),
        ("Recent Work", recent_work_section, RECENT_WORK_SECTION_TOKEN_BUDGET),
        ("Machine / Workspace Map", workspace_section, WORKSPACE_SECTION_TOKEN_BUDGET),
        (
            "Notes",
            "Built at realtime startup from the current thread history, local thread metadata, "
            "and a bounded local workspace scan. This excludes repo memory instructions, AGENTS "
            "files, project-doc prompt blends, and memory summaries.",
            NOTES_SECTION_TOKEN_BUDGET,
        ),
    ):
        section = _format_startup_section(title, body, budget)
        if section is not None:
            parts.append(section)

    body = "\n\n".join(parts)
    return f"{STARTUP_CONTEXT_OPEN_TAG}\n{body}\n{STARTUP_CONTEXT_CLOSE_TAG}"


async def start_runtime(session, params: Start, *, desktop_voice=None):
    conversation_id = params.thread_id
    conversation = session.conversation_repo.get_conversation(conversation_id)
    if conversation is None or conversation.archived:
        raise ValueError("The realtime thread does not exist or is archived")
    owner = thread_runtime(session, conversation_id)
    config = capture_config(session, conversation_id)
    if not config.configured:
        raise ValueError("The selected provider has no configured realtime endpoint/authentication")
    workspace = session.session_lifecycle.workspace_root_for_conversation(conversation)

    async def emit(payload):
        # The service belongs to this thread across window navigation and WS
        # reattachment. Media stays live; timeline completion is durable below.
        with session.event_outbox.bind_client_command("", ""), session.event_outbox.bind_connection_generation(None):
            await session.send_payload(payload, log_context=payload["type"], wait_for_delivery=False)

    async def commit(item):
        kind = item["type"]
        message = {"id": item["id"], "role": item["role"] if kind == "transcriptSegment" else "assistant",
            "content": item["text"] if kind == "transcriptSegment" else "",
            "blocks": [{"type": "realtime", "item": item}], "timestamp": datetime.now(timezone.utc).isoformat()}
        saved = await asyncio.to_thread(session.conversation_repo.upsert_transcript_message, conversation_id, message)
        if saved is None:
            raise ValueError("The realtime thread disappeared before its timeline item was saved")

    async def delegate(prompt, delegation):
        running = session.running_agent_task_for(conversation_id)
        wrapped = handoff_delegation_fragment(prompt, delegation.transcript_delta)
        data = {
            "conversation_id": conversation_id,
            "content": wrapped,
            "assistant_message_id": delegation.assistant_message_id,
            "user_message_id": delegation.user_message_id,
        }
        steered = running is not None
        if running is not None:
            state = session._conversation_streams[conversation_id]
            data.update(streaming_behavior="steer", expected_turn_id=state["turn_id"])
            delegation.turn_id = state["turn_id"]
        with session.event_outbox.bind_client_command("", ""), session.event_outbox.bind_connection_generation(None):
            await session.command_dispatcher._handle_command(
                RealtimeDelegationCommand(type="user_message", data=data, public_content=prompt)
            )
        if not steered and delegation.turn_id is None:
            stream_state = session._conversation_streams.get(conversation_id)
            if isinstance(stream_state, dict) and stream_state.get("turn_id"):
                delegation.turn_id = stream_state["turn_id"]
        return steered

    async def record_tail(text, identity):
        from backend.agent.context import ContextBuilder
        async with session._conversation_projection_lock(conversation_id):
            current = await asyncio.to_thread(session.conversation_repo.get_conversation, conversation_id)
            if current is None:
                raise ValueError("The realtime thread disappeared before its transcript context was saved")
            run = session.run_manager.context_for(conversation_id)
            builder = run.context_builder if run is not None else None
            if builder is None:
                builder = ContextBuilder(conversation_id=conversation_id,
                    workspace_root=session.session_lifecycle.workspace_root_for_conversation(current))
                builder.load_snapshot(current.context_snapshot)
                if run is not None:
                    run.realtime_history_fragments.append((identity, text))
            builder.append_realtime_transcript_tail(text, identity)
            committed = await asyncio.to_thread(session.conversation_repo.commit_turn_projection,
                conversation_id, assistant_message=None, context_snapshot=builder.export_snapshot(), expected_revision=current.revision)
            if committed is None:
                raise ValueError("The realtime thread disappeared before its transcript context was saved")
            if run is not None:
                run.conversation_revision = committed.revision

    def activity_changed():
        session.ws_manager.note_execution_activity(conversation_id)

    service = RealtimeRuntime(config, params, emit=emit, commit=commit, delegate=delegate, record_tail=record_tail,
        track_admission=lambda task: session.command_dispatcher.track_execution_command_task(task, conversation_id=conversation_id),
        startup_context=(
            config.startup_context
            if config.startup_context is not None
            else startup_context(
                conversation,
                repository=session.conversation_repo,
                workspace_root=workspace,
            )
        ),
        active_changed=activity_changed)
    if desktop_voice is not None:
        from backend.realtime.desktop_client import DesktopVoiceClient
        service.desktop_client = DesktopVoiceClient(session, desktop_voice)
    session.ws_manager.load_conversation_execution(conversation_id, session)
    while (previous := owner.realtime_runtime) is not None:
        await previous.aclose()
        if owner.realtime_runtime is previous:
            owner.realtime_runtime = None
    owner.realtime_runtime = service
    service.launch()
    return service
