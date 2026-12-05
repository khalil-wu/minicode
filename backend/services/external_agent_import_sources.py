"""Local Claude Code / Cursor formats from Codex external-agent-migration.

Detection reads metadata and files. It never evaluates imported instructions,
connects MCP servers, runs hooks, or opens provider accounts.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from typing import Any
import yaml


PROVIDERS = {
    "claude": {"name": "Claude Code", "directory": ".claude"},
    "claude_cowork": {"name": "Claude Cowork", "directory": ".claude-cowork"},
    "cursor": {"name": "Cursor", "directory": ".cursor"},
}
ITEM_TYPES = ("sessions", "projects", "instructions", "settings", "skills", "plugins", "mcp", "agents", "hooks", "commands", "memory")
CURSOR_HOOK_EVENTS = {"preToolUse": "pre_tool_use", "postToolUse": "post_tool_use", "preCompact": "pre_compact",
                      "postCompact": "post_compact", "sessionStart": "session_start", "subagentStart": "subagent_start",
                      "subagentStop": "subagent_stop", "beforeSubmitPrompt": "user_prompt_submit", "stop": "stop"}

# Matches Codex `codex-rs/hooks/src/lib.rs:51-61` HOOK_EVENT_NAMES_WITH_MATCHERS.
HOOK_EVENT_NAMES_WITH_MATCHERS: frozenset[str] = frozenset({
    "pre_tool_use",
    "permission_request",
    "post_tool_use",
    "pre_compact",
    "post_compact",
    "session_start",
    "session_end",
    "subagent_start",
    "subagent_stop",
})

# Matches Codex `codex-rs/external-agent-migration/src/hooks_cur.rs:72-85`.
_ALLOWED_CURSOR_HOOK_KEYS: frozenset[str] = frozenset({
    "command",
    "failClosed",
    "matcher",
    "statusMessage",
    "timeout",
    "timeoutSec",
    "type",
})

MAX_MIGRATED_COMMAND_SKILL_BYTES = 4_000
CLAUDE_OFFICIAL_MARKETPLACES: dict[str, str] = {
    "claude-plugins-official": "anthropics/claude-plugins-official",
    "claude-code-plugins": "anthropics/claude-code",
}

_URL_OR_EMAIL_RE = re.compile(
    r"""(?ix)
    (?:https?|ftp|mailto|file|ssh)://[^\s<>"'()]+
    |mailto:[^\s<>"'()]+
    |[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}
    |(?<![A-Za-z0-9_@/.:-])(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?::\d+(?::\d+)?)?(?:/[^\s<>"'()]*)?
    """
)


def _is_word_char(ch: str) -> bool:
    return ch.isascii() and (ch.isalnum() or ch == "_")


def _replace_with_boundaries(text: str, needle: str, replacement: str, *, case_sensitive: bool) -> str:
    if not needle:
        return text
    haystack = text if case_sensitive else text.lower()
    target = needle if case_sensitive else needle.lower()
    out: list[str] = []
    last_emitted = 0
    search_start = 0
    n_len = len(target)
    t_len = len(text)
    while True:
        idx = haystack.find(target, search_start)
        if idx < 0:
            break
        end = idx + n_len
        before_ok = idx == 0 or not _is_word_char(text[idx - 1])
        after_ok = end == t_len or not _is_word_char(text[end])
        if before_ok and after_ok:
            out.append(text[last_emitted:idx])
            out.append(replacement)
            last_emitted = end
            search_start = end
        else:
            search_start = idx + 1
    if last_emitted == 0:
        return text
    out.append(text[last_emitted:])
    return "".join(out)


@dataclass(frozen=True)
class RewriteProfile:
    """URL- and word-boundary-safe text rewriter (1:1 with codex-rs/external-agent-migration/src/rewrite.rs)."""

    doc_file_name: str
    term_variants: tuple[str, ...] = ()
    case_sensitive_term_variants: tuple[str, ...] = ()

    def _is_doc_file_reference(self, matched: str) -> bool:
        path_part = re.split(r"[?#]", matched, maxsplit=1)[0]
        parts = path_part.split(":", 2)
        if not parts or parts[0].lower() != self.doc_file_name.lower():
            return False
        return all(bool(p) and p.isascii() and p.isdigit() for p in parts[1:])

    def _rewrite_terms(self, content: str) -> str:
        rewritten = _replace_with_boundaries(
            content, self.doc_file_name, "AGENTS.md", case_sensitive=False
        )
        for variant in self.term_variants:
            rewritten = _replace_with_boundaries(
                rewritten, variant, "Codex", case_sensitive=False
            )
        for variant in self.case_sensitive_term_variants:
            rewritten = _replace_with_boundaries(
                rewritten, variant, "Codex", case_sensitive=True
            )
        return rewritten

    def rewrite(self, content: str) -> str:
        if not content:
            return content
        parts: list[str] = []
        cursor = 0
        for match in _URL_OR_EMAIL_RE.finditer(content):
            token = match.group(0)
            if self._is_doc_file_reference(token):
                continue
            parts.append(self._rewrite_terms(content[cursor:match.start()]))
            parts.append(token)
            cursor = match.end()
        parts.append(self._rewrite_terms(content[cursor:]))
        return "".join(parts)


CLAUDE_REWRITE_PROFILE = RewriteProfile(
    doc_file_name="CLAUDE.md",
    term_variants=("claude code", "claude-code", "claude_code", "claudecode", "claude"),
)
CURSOR_REWRITE_PROFILE = RewriteProfile(
    doc_file_name=".cursorrules",
    term_variants=(),
    case_sensitive_term_variants=("Cursor",),
)


def rewrite_profile_for_provider(provider: str) -> RewriteProfile:
    return CURSOR_REWRITE_PROFILE if provider == "cursor" else CLAUDE_REWRITE_PROFILE


_SHELL_PATH_BOUNDARIES = frozenset({"=", ";", "|", "&", "<", ">", "(", ")"})
_DYNAMIC_HOOK_SUFFIX_CHARS = frozenset({"\\", "$", "`", "*", "?", "[", "{", "}"})


def _is_shell_path_boundary(ch: str) -> bool:
    return ch.isspace() or ch in _SHELL_PATH_BOUNDARIES


def _shell_single_quote(value: str) -> str:
    return "'" + value.replace("'", "'\\''") + "'"


def _is_pure_shell_path_content(content: str, source_hooks_start: int) -> bool:
    prefix = content[:source_hooks_start]
    return (prefix == "" or prefix == "./" or prefix.endswith("/")) and not any(
        _is_shell_path_boundary(ch) for ch in prefix
    )


def _is_static_hook_path_suffix(suffix: str) -> bool:
    return bool(suffix) and not any(ch in _DYNAMIC_HOOK_SUFFIX_CHARS for ch in suffix)


def _target_hook_path_replacement(
    target_hooks_dir: Path,
    path: str,
    source_hooks_start: int,
    suffix: str,
) -> str | None:
    if not _is_pure_shell_path_content(path, source_hooks_start) or not _is_static_hook_path_suffix(suffix):
        return None
    return _shell_single_quote(str(target_hooks_dir / suffix))


def _looks_like_windows_hook_command(command: str, source_config_dir: str) -> bool:
    return (
        f"{source_config_dir}\\hooks\\" in command
        or "%CLAUDE_PROJECT_DIR%" in command
        or "$env:CLAUDE_PROJECT_DIR" in command
        or "%CURSOR_PROJECT_DIR%" in command
        or "$env:CURSOR_PROJECT_DIR" in command
    )


def _replace_quoted_hook_paths(
    command: str,
    quote: str,
    source_hooks_path: str,
    target_hooks_dir: Path,
) -> str:
    rewritten = command
    search_start = 0
    while True:
        start = rewritten.find(quote, search_start)
        if start < 0:
            break
        content_start = start + len(quote)
        end = rewritten.find(quote, content_start)
        if end < 0:
            break
        content = rewritten[content_start:end]
        src_idx = content.find(source_hooks_path)
        if src_idx >= 0:
            suffix = content[src_idx + len(source_hooks_path):]
            replacement = _target_hook_path_replacement(target_hooks_dir, content, src_idx, suffix)
            if replacement is not None:
                rewritten = rewritten[:start] + replacement + rewritten[end + len(quote):]
                search_start = start + len(replacement)
                continue
        search_start = end + len(quote)
    return rewritten


def _find_unquoted_source_hook_path(command: str, source_hooks_path: str, start: int) -> int:
    in_single = False
    in_double = False
    escaped = False
    length = len(command)
    i = start
    while i < length:
        ch = command[i]
        if escaped:
            escaped = False
            i += 1
            continue
        if not in_single and ch == "\\":
            escaped = True
            i += 1
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif not in_single and not in_double and command.startswith(source_hooks_path, i):
            return i
        i += 1
    return -1


def _shell_path_start(command: str, end: int) -> int:
    for idx in range(end - 1, -1, -1):
        if _is_shell_path_boundary(command[idx]):
            return idx + 1
    return 0


def _shell_path_end(command: str, start: int) -> int:
    escaped = False
    for idx in range(start, len(command)):
        ch = command[idx]
        if escaped:
            escaped = False
            continue
        if ch == "\\":
            escaped = True
            continue
        if _is_shell_path_boundary(ch):
            return idx
    return len(command)


def _replace_unquoted_hook_paths(
    command: str,
    source_hooks_path: str,
    target_hooks_dir: Path,
) -> str:
    rewritten = command
    search_start = 0
    while True:
        src_start = _find_unquoted_source_hook_path(rewritten, source_hooks_path, search_start)
        if src_start < 0:
            break
        path_start = _shell_path_start(rewritten, src_start)
        path_end = _shell_path_end(rewritten, src_start + len(source_hooks_path))
        if path_start > 0 and rewritten[path_start - 1] == "=":
            search_start = src_start + len(source_hooks_path)
            continue
        path_str = rewritten[path_start:path_end]
        suffix = rewritten[src_start + len(source_hooks_path):path_end]
        replacement = _target_hook_path_replacement(
            target_hooks_dir, path_str, src_start - path_start, suffix
        )
        if replacement is not None:
            rewritten = rewritten[:path_start] + replacement + rewritten[path_end:]
            search_start = path_start + len(replacement)
        else:
            search_start = src_start + len(source_hooks_path)
    return rewritten


def rewrite_hook_command_for_source(
    command: str,
    target_config_dir: Path | None,
    source_external_agent_dir: Path,
) -> str:
    """Shell-lexer-aware hook path rewriter (1:1 with hooks_common.rs:34-239)."""
    source_config_dir = source_external_agent_dir.name or ".claude"
    if _looks_like_windows_hook_command(command, source_config_dir):
        return command
    rewritten = command.replace("CLAUDE_PROJECT_DIR", "MINICODE_PROJECT_DIR").replace(
        "CURSOR_PROJECT_DIR", "MINICODE_PROJECT_DIR"
    )
    if target_config_dir is None:
        return rewritten
    target_hooks_dir = Path(target_config_dir) / "hooks"
    source_hooks_path = f"{source_config_dir}/hooks/"
    rewritten = _replace_quoted_hook_paths(rewritten, "'", source_hooks_path, target_hooks_dir)
    rewritten = _replace_quoted_hook_paths(rewritten, '"', source_hooks_path, target_hooks_dir)
    return _replace_unquoted_hook_paths(rewritten, source_hooks_path, target_hooks_dir)


def _json_u64(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int) and value >= 0:
        return value
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    return None


def command_skill_slug(relative_path: Path) -> str:
    stem_parts = [part.strip().lower() for part in relative_path.with_suffix("").parts if part.strip()]
    raw = "-".join(stem_parts) or "command"
    slug = re.sub(r"[^a-z0-9._-]+", "-", raw).strip("-.")
    return slug or "command"


def convert_command_markdown_to_skill(
    source: Path,
    *,
    relative_path: Path,
    provider: str,
) -> tuple[str, str]:
    """Convert external `commands/*.md` into a standard `SKILL.md` with RewriteProfile."""
    raw = source.read_text(encoding="utf-8-sig")
    profile = rewrite_profile_for_provider(provider)
    slug = command_skill_slug(relative_path)
    frontmatter: dict[str, Any] = {}
    body = raw
    match = re.match(r"\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)", raw, re.DOTALL)
    if match is not None:
        try:
            parsed = yaml.safe_load(match.group(1))
            if isinstance(parsed, dict):
                frontmatter = parsed
        except yaml.YAMLError:
            pass
        body = raw[match.end():]
    raw_desc = str(frontmatter.get("description") or "").strip()
    description = profile.rewrite(raw_desc) if raw_desc else f"Migrated command {slug}"
    rewritten_body = profile.rewrite(body.strip())
    if not rewritten_body:
        raise ExternalImportSourceError(
            "Command markdown body is empty.",
            code="command_empty",
            error_type="invalid_source",
        )
    header = yaml.safe_dump(
        {"name": slug, "description": description},
        sort_keys=False,
        allow_unicode=True,
    ).strip()
    rendered = f"---\n{header}\n---\n\n{rewritten_body}\n"
    if len(rendered.encode("utf-8")) > MAX_MIGRATED_COMMAND_SKILL_BYTES:
        raise ExternalImportSourceError(
            f"Command exceeds maximum migrated skill size ({MAX_MIGRATED_COMMAND_SKILL_BYTES} bytes).",
            code="command_too_large",
            error_type="unsupported_command",
        )
    return slug, rendered


class ExternalImportSourceError(ValueError):
    """Structured source parsing error aligned with Codex import error fields."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "source_error",
        error_type: str = "invalid_source",
        sub_error_type: str = "",
    ) -> None:
        super().__init__(message)
        self.code = code
        self.error_type = error_type
        self.sub_error_type = sub_error_type


@dataclass
class ImportItem:
    provider_id: str
    item_type: str
    title: str
    source: Path
    target: Path
    workspace_root: str = ""
    key: str = ""
    value: Any = None
    supported: bool = True
    reason: str = ""
    id: str = field(init=False)

    def __post_init__(self):
        self.id = hashlib.sha256(f"{self.provider_id}\0{self.item_type}\0{self.source}\0{self.key}".encode()).hexdigest()[:24]

    def public(self) -> dict:
        return {"id": self.id, "provider_id": self.provider_id, "item_type": self.item_type, "title": self.title,
                "source_path": str(self.source), "target_path": str(self.target), "workspace_root": self.workspace_root,
                "supported": self.supported, "reason": self.reason}


def read_json(path: Path) -> dict:
    if not path.is_file():
        return {}
    value = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(value, dict):
        raise ValueError(f"{path}: JSON root must be an object")
    return value


def merge_objects(target: dict, source: dict) -> dict:
    for key, value in source.items():
        if isinstance(value, dict) and isinstance(target.get(key), dict):
            merge_objects(target[key], value)
        else:
            target[key] = value
    return target


def source_settings(provider: str, directory: Path, home_scope: bool) -> tuple[Path, dict]:
    filename = "settings.json" if provider == "claude" else "cli-config.json" if home_scope else "cli.json"
    path = directory / filename
    settings = read_json(path)
    if provider == "claude":
        local = directory / "settings.local.json"
        if local.is_file():
            merge_objects(settings, read_json(local))
            if not path.is_file():
                path = local
    return path, settings


def migrated_settings(provider: str, settings: dict) -> dict:
    result: dict = {}
    environment = {key: str(value).lower() if isinstance(value, bool) else str(value)
                   for key, value in (settings.get("env", {}) if isinstance(settings.get("env", {}), dict) else {}).items()
                   if isinstance(value, (str, int, float, bool))}
    if environment:
        result["shell_environment_policy"] = {"inherit": "core", "set": environment}
    if provider == "claude" and isinstance(settings.get("sandbox"), dict) and settings["sandbox"].get("enabled") is True:
        result["sandbox_mode"] = "workspace-write"
    return result


def migrated_agent(path: Path, *, provider: str = "claude") -> dict:
    raw = path.read_text(encoding="utf-8-sig")
    document = re.match(r"^---\s*\n(.*?)\n---\s*\n?", raw, re.S)
    if document is None:
        raise ExternalImportSourceError(
            "Agent import requires YAML name and description metadata.",
            code="yaml_frontmatter_missing",
            error_type="unsupported_agent_definition",
            sub_error_type="yaml_frontmatter_invalid",
        )
    try:
        fields = yaml.safe_load(document[1])
    except yaml.YAMLError as error:
        raise ExternalImportSourceError(
            f"Invalid Agent metadata: {error.problem}",
            code="yaml_frontmatter_invalid",
            error_type="unsupported_agent_definition",
            sub_error_type="yaml_frontmatter_invalid",
        ) from error
    if not isinstance(fields, dict) or any(not isinstance(fields.get(key), str) or not fields[key].strip() for key in ("name", "description")):
        raise ExternalImportSourceError(
            "Agent import requires non-empty name and description metadata.",
            code="agent_metadata_missing",
            error_type="unsupported_agent_definition",
            sub_error_type="agent_metadata_invalid",
        )
    profile = rewrite_profile_for_provider(provider)
    effort = fields.get("effort", "")
    effort = "xhigh" if effort == "max" else effort if effort in {"none", "minimal", "low", "medium", "high", "xhigh"} else ""
    prompt_text = raw[document.end():].strip()
    rewritten_prompt = profile.rewrite(prompt_text) if prompt_text else "No subagent instructions were found."
    return {"name": fields["name"], "description": profile.rewrite(fields["description"]), "prompt": rewritten_prompt,
            "effort": "off" if effort == "none" else effort,
            "permission_mode": {"acceptEdits": "auto", "readOnly": "plan"}.get(fields.get("permissionMode"), "")}


def migrated_mcp(provider: str, directory: Path, scope_root: Path, home: Path, settings: dict) -> list[tuple[Path, str, dict]]:
    candidates = [(directory / "mcp.json", read_json(directory / "mcp.json"))] if provider == "cursor" else [
        (scope_root / ".mcp.json", read_json(scope_root / ".mcp.json")),
        (scope_root / ".claude.json", read_json(scope_root / ".claude.json")),
    ]
    if provider == "claude" and scope_root != home:
        document = read_json(home / ".claude.json")
        candidates.append((home / ".claude.json", {"projects": document.get("projects", {})}))
    result: dict[str, tuple[Path, str, dict]] = {}
    for path, document in candidates:
        servers = dict(document.get("mcpServers", {}))
        for root, project in document.get("projects", {}).items():
            if Path(root).expanduser().resolve() == scope_root:
                servers.update(project.get("mcpServers", {}))
        for name, raw in servers.items():
            if not isinstance(raw, dict):
                raise ValueError(f"{path}: MCP server {name!r} must be an object")
            enabled_names = settings.get("enabledMcpjsonServers", [])
            if (raw.get("enabled") is False or raw.get("disabled") is True
                    or name in settings.get("disabledMcpjsonServers", [])
                    or enabled_names and name not in enabled_names):
                continue
            value = mcp_server_value(raw)
            result[name] = (path, name, value)
    return list(result.values())


_ENV_PLACEHOLDER_ANY_RE = re.compile(r"\$\{[^}]+\}")
_ENV_PLACEHOLDER_EXACT_RE = re.compile(r"^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$")
_BEARER_ENV_PLACEHOLDER_RE = re.compile(r"^Bearer\s+\$\{([A-Za-z_][A-Za-z0-9_]*)\}$", re.IGNORECASE)


def mcp_server_value(raw: dict) -> dict:
    """Convert an external Claude/Cursor MCP server entry into MiniCode/Codex format.

    Aligns 1:1 with `codex-rs/external-agent-migration/src/mcp.rs`:
    - `Authorization: Bearer ${VAR}` -> `bearer_token_env_var = VAR`
    - `Header: ${VAR}` -> `env_http_headers[Header] = VAR`
    - `env: { KEY: "${VAR}" }` -> `env_vars` entry `VAR` (when KEY == VAR)
    - Unsupported inline/default placeholders (`${VAR:-default}`, `${VAR}` inside
      `url`/`command`/`args`, or partial header values) are rejected cleanly via
      `_unsupported_reason` instead of persisting literal `${TOKEN}` strings.
    """
    transport = raw.get("type", "stdio" if raw.get("command") else "http")
    if transport in {"http", "streamable-http", "streamable_http", "streamableHttp"}:
        transport = "http"
    value: dict[str, Any] = {
        key: raw[key]
        for key in ("command", "args", "env", "url", "headers", "cwd", "enabled", "auto_start")
        if key in raw
    }
    if raw.get("disabled") is True:
        value["enabled"] = False
    value["transport"] = transport

    unsupported_reasons: list[str] = []

    for field_name in ("url", "command", "cwd"):
        raw_str = value.get(field_name)
        if isinstance(raw_str, str) and _ENV_PLACEHOLDER_ANY_RE.search(raw_str):
            unsupported_reasons.append(
                f"MCP '{field_name}' contains an unsupported inline environment placeholder."
            )
    raw_args = value.get("args")
    if isinstance(raw_args, list):
        for arg in raw_args:
            if isinstance(arg, str) and _ENV_PLACEHOLDER_ANY_RE.search(arg):
                unsupported_reasons.append(
                    "MCP 'args' contains an unsupported inline environment placeholder."
                )
                break

    raw_headers = value.get("headers")
    if isinstance(raw_headers, dict):
        static_headers: dict[str, Any] = {}
        env_http_headers: dict[str, str] = {}
        bearer_env_var: str | None = None
        for header_name, header_val in raw_headers.items():
            if not isinstance(header_val, str):
                static_headers[header_name] = header_val
                continue
            trimmed = header_val.strip()
            if str(header_name).lower() == "authorization":
                bearer_match = _BEARER_ENV_PLACEHOLDER_RE.fullmatch(trimmed)
                if bearer_match:
                    bearer_env_var = bearer_match.group(1)
                    continue
            exact_match = _ENV_PLACEHOLDER_EXACT_RE.fullmatch(trimmed)
            if exact_match:
                env_http_headers[str(header_name)] = exact_match.group(1)
                continue
            if _ENV_PLACEHOLDER_ANY_RE.search(header_val):
                unsupported_reasons.append(
                    f"MCP header '{header_name}' uses an unsupported placeholder syntax."
                )
                continue
            static_headers[header_name] = header_val
        if static_headers:
            value["headers"] = static_headers
        else:
            value.pop("headers", None)
        if env_http_headers:
            value["env_http_headers"] = env_http_headers
        if bearer_env_var:
            value["bearer_token_env_var"] = bearer_env_var

    raw_env = value.get("env")
    if isinstance(raw_env, dict):
        static_env: dict[str, Any] = {}
        env_vars: list[str] = list(raw.get("env_vars") or []) if isinstance(raw.get("env_vars"), list) else []
        for env_key, env_val in raw_env.items():
            if not isinstance(env_val, str):
                static_env[env_key] = env_val
                continue
            exact_match = _ENV_PLACEHOLDER_EXACT_RE.fullmatch(env_val.strip())
            if exact_match:
                ref_var = exact_match.group(1)
                if ref_var == str(env_key):
                    if ref_var not in env_vars:
                        env_vars.append(ref_var)
                    continue
                unsupported_reasons.append(
                    f"MCP env '{env_key}' remaps another variable '${{{ref_var}}}', which cannot be represented safely."
                )
                continue
            if _ENV_PLACEHOLDER_ANY_RE.search(env_val):
                unsupported_reasons.append(
                    f"MCP env '{env_key}' uses an unsupported placeholder syntax."
                )
                continue
            static_env[env_key] = env_val
        if static_env:
            value["env"] = static_env
        else:
            value.pop("env", None)
        if env_vars:
            value["env_vars"] = env_vars

    if unsupported_reasons:
        value["_unsupported_reason"] = "; ".join(dict.fromkeys(unsupported_reasons))
    return value


def migrated_hooks(
    provider: str,
    directory: Path,
    settings: dict,
    *,
    target_config_dir: Path | None = None,
) -> tuple[Path, dict, list[str]]:
    from backend.hooks.models import HookEvent

    path = directory / ("settings.json" if provider == "claude" else "hooks.json")
    payload = settings if provider == "claude" else read_json(path)
    if payload.get("disableAllHooks") is True:
        return path, {}, []
    profile = rewrite_profile_for_provider(provider)
    converted: dict[str, list] = {}
    unsupported: list[str] = []
    valid_events = {event.value for event in HookEvent}
    for source_event, groups in payload.get("hooks", {}).items():
        event = re.sub(r"(?<!^)(?=[A-Z])", "_", source_event).lower() if provider == "claude" else CURSOR_HOOK_EVENTS.get(source_event)
        if event not in valid_events:
            unsupported.append(source_event)
            continue
        if not isinstance(groups, list):
            unsupported.append(source_event)
            continue
        if provider == "cursor":
            normalized_groups = []
            for raw_handler in groups:
                if not isinstance(raw_handler, dict):
                    unsupported.append(source_event)
                    continue
                # Strict unknown-key rejection for Cursor hooks (hooks_cur.rs:72-85).
                if any(key not in _ALLOWED_CURSOR_HOOK_KEYS for key in raw_handler.keys()):
                    unsupported.append(source_event)
                    continue
                normalized_groups.append({"matcher": raw_handler.get("matcher"), "hooks": [raw_handler]})
            groups = normalized_groups
        for group in groups:
            if not isinstance(group, dict):
                unsupported.append(source_event)
                continue
            handlers = []
            for raw in group.get("hooks", []):
                if (
                    not isinstance(raw, dict)
                    or raw.get("type", "command") != "command"
                    or not isinstance(raw.get("command"), str)
                    or not raw["command"].strip()
                ):
                    unsupported.append(source_event)
                    continue
                rewritten_cmd = rewrite_hook_command_for_source(
                    raw["command"].strip(),
                    target_config_dir,
                    directory,
                )
                handler: dict[str, Any] = {"type": "command", "command": rewritten_cmd}
                timeout_val = _json_u64(raw.get("timeout") if "timeout" in raw else raw.get("timeoutSec"))
                if timeout_val is not None:
                    handler["timeout"] = timeout_val
                status_msg = raw.get("statusMessage")
                if isinstance(status_msg, str) and status_msg:
                    handler["statusMessage"] = profile.rewrite(status_msg)
                handlers.append(handler)
            if handlers:
                group_payload: dict[str, Any] = {"hooks": handlers}
                raw_matcher = group.get("matcher")
                if (
                    event in HOOK_EVENT_NAMES_WITH_MATCHERS
                    and isinstance(raw_matcher, str)
                    and raw_matcher.strip()
                ):
                    group_payload["matcher"] = raw_matcher
                converted.setdefault(event, []).append(group_payload)
    return path, converted, sorted(set(unsupported))


def _content_text(content: Any) -> tuple[str, bool]:
    if isinstance(content, str):
        return content, False
    if content is not None and not isinstance(content, list):
        raise ValueError("Unsupported transcript message content shape.")
    parts = []
    only_results = bool(content)
    for block in content or []:
        if not isinstance(block, dict):
            continue
        kind = block.get("type")
        if kind == "thinking":
            continue
        if kind == "text":
            parts.append(str(block.get("text", "")))
        elif kind == "tool_use":
            parts.append(f"[external_agent_tool_call: {block.get('name', 'unknown')}]\ninput: {json.dumps(block.get('input', {}), ensure_ascii=False)[:2000]}\n[/external_agent_tool_call]")
        elif kind == "tool_result":
            value, _ = _content_text(block.get("content"))
            label = ": error" if block.get("is_error") else ""
            parts.append(f"[external_agent_tool_result{label}]\n{value[:4000]}\n[/external_agent_tool_result]")
        else:
            parts.append(f"[external unsupported block: {kind}]")
        if kind != "tool_result":
            only_results = False
    return "\n\n".join(part for part in parts if part.strip()), only_results


def read_session(path: Path, provider: str, fallback_cwd: str = "", *, summary_only: bool = False) -> dict:
    messages = []
    count = 0
    fallback_title = ""
    cwd = ""
    custom_title = ""
    ai_title = ""
    latest = 0.0
    with path.open(encoding="utf-8-sig") as stream:
        # Source captures the opened transcript's fallback timestamp once.
        # A pathname lookup per message also observes a replacement file.
        is_claude_family = provider in {"claude", "claude_cowork"}
        fallback_timestamp_ms = os.fstat(stream.fileno()).st_mtime * 1000 if not is_claude_family else 0
        for line in stream:
            if not line.strip():
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError as error:
                raise ExternalImportSourceError(
                    str(error),
                    code="transcript_parse_error",
                    error_type="invalid_source",
                    sub_error_type="transcript_parse_error",
                ) from error
            if not isinstance(record, dict):
                continue
            if not cwd and isinstance(record.get("cwd"), str):
                cwd = record["cwd"]
            if record.get("type") == "custom-title":
                custom_title = record.get("customTitle") or custom_title
            if record.get("type") == "ai-title":
                ai_title = record.get("aiTitle") or ai_title
            role = record.get("type") if is_claude_family else record.get("role")
            if role not in {"user", "assistant"} or record.get("isMeta") or record.get("isSidechain"):
                continue
            message = record.get("message")
            if not isinstance(message, dict):
                continue
            text, only_results = _content_text(message.get("content"))
            if not text.strip():
                continue
            if only_results:
                role = "assistant"
            if role == "user":
                wrapped = re.fullmatch(r"\s*(?:(?:<timestamp>.*?</timestamp>|<cursor_commands>.*?</cursor_commands>)\s*)*<user_query>(.*?)</user_query>\s*", text, re.S)
                if wrapped:
                    text = wrapped[1].strip()
            stamp = record.get("timestamp")
            seconds = datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp() if isinstance(stamp, str) else float(record.get("timestamp_ms", fallback_timestamp_ms)) / 1000
            latest = max(latest, seconds)
            count += 1
            if role == "user" and not fallback_title:
                fallback_title = text.strip().splitlines()[0][:100]
            if not summary_only:
                messages.append({"id": f"imported_{count - 1}", "role": role, "content": text, "timestamp": seconds * 1000})
    if not count:
        raise ExternalImportSourceError(
            "No supported user or assistant messages were found in this transcript.",
            code="empty_transcript",
            error_type="invalid_source",
            sub_error_type="empty_transcript",
        )
    if latest <= 0:
        raise ExternalImportSourceError(
            "The source transcript does not contain dated messages.",
            code="missing_dates",
            error_type="invalid_source",
            sub_error_type="missing_dates",
        )
    title = custom_title or ai_title
    if not title:
        title = fallback_title or "Imported chat"
    return {"title": title, "workspace_root": cwd or fallback_cwd, "messages": messages, "latest_timestamp": latest}


def normalized_connector_display_name(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = " ".join(raw.split()).strip()
    return cleaned or None


def claude_connector_metadata_roots(external_agent_home: Path) -> list[Path]:
    """Return Claude Desktop / CLI session metadata roots (1:1 with source/cla.rs:34-74)."""
    roots: list[Path] = []
    home = external_agent_home.parent
    if home and str(home):
        if os.name == "nt":
            roaming = Path(os.environ.get("APPDATA") or (home / "AppData" / "Roaming"))
            local = Path(os.environ.get("LOCALAPPDATA") or (home / "AppData" / "Local"))
            roots.extend([
                local / "Packages" / "Claude_pzs8sxrjxfjjc" / "LocalCache" / "Roaming" / "Claude",
                roaming / "Claude",
                home / "AppData" / "Roaming" / "Claude",
            ])
        elif sys.platform == "darwin":
            roots.append(home / "Library" / "Application Support" / "Claude")
        else:
            roots.append(home / ".config" / "Claude")
    roots.append(external_agent_home)
    deduped: list[Path] = []
    seen: set[Path] = set()
    for candidate in roots:
        resolved = candidate.expanduser()
        if resolved not in seen:
            seen.add(resolved)
            deduped.append(resolved)
    return deduped


def detect_claude_session_connectors_by_source_path(
    session_paths: list[Path],
    connector_metadata_roots: list[Path],
) -> dict[str, list[dict[str, Any]]]:
    """Detect MCP connectors used in Claude sessions (1:1 with connectors_cla.rs:36-200)."""
    attributions_by_session_id: dict[str, list[tuple[str, set[str]]]] = {}
    for session_path in session_paths:
        if not session_path.is_file():
            continue
        session_id = session_path.stem.strip()
        if not session_id:
            continue
        server_ids: set[str] = set()
        try:
            with session_path.open(encoding="utf-8-sig") as handle:
                for line in handle:
                    stripped = line.strip()
                    if not stripped:
                        continue
                    try:
                        rec = json.loads(stripped)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(rec, dict):
                        continue
                    attr = rec.get("attributionMcpServer")
                    if isinstance(attr, str) and attr.strip():
                        server_ids.add(attr.strip())
        except OSError:
            continue
        if server_ids:
            canonical = str(session_path.resolve())
            attributions_by_session_id.setdefault(session_id, []).append((canonical, server_ids))

    if not attributions_by_session_id:
        return {}

    names_by_path: dict[str, dict[str, str]] = {}
    for metadata_root in connector_metadata_roots:
        manifests_root = metadata_root / "claude-code-sessions"
        if not manifests_root.is_dir():
            continue
        for manifest_path in sorted(manifests_root.rglob("*.json")):
            if not manifest_path.is_file():
                continue
            try:
                manifest = read_json(manifest_path)
            except (OSError, ValueError):
                continue
            cli_session_id = str(manifest.get("cliSessionId") or "").strip()
            if not cli_session_id or cli_session_id not in attributions_by_session_id:
                continue
            servers = manifest.get("remoteMcpServersConfig")
            if not isinstance(servers, list):
                continue
            for server in servers:
                if not isinstance(server, dict):
                    continue
                name = normalized_connector_display_name(server.get("name"))
                if not name:
                    continue
                server_uuid = str(server.get("uuid") or "").strip()
                for canonical_path, attributed_ids in attributions_by_session_id[cli_session_id]:
                    matches_uuid = bool(server_uuid and server_uuid in attributed_ids)
                    matches_name = any(sid.casefold() == name.casefold() for sid in attributed_ids)
                    if not matches_uuid and not matches_name:
                        continue
                    names_by_path.setdefault(canonical_path, {}).setdefault(name.casefold(), name)

    result: dict[str, list[dict[str, Any]]] = {}
    for canonical_path, name_map in names_by_path.items():
        candidates = [
            {"name": display_name, "session_count": 1, "source": "remote_mcp_servers_config"}
            for _k, display_name in sorted(name_map.items())
        ]
        if candidates:
            result[canonical_path] = candidates
    return result


def _cursor_cached_connector_names_by_server_id(external_agent_home: Path) -> dict[str, str]:
    cache_root = external_agent_home / "plugins" / "cache"
    if not cache_root.is_dir():
        return {}
    mapping: dict[str, str] = {}
    for manifest_path in sorted(cache_root.glob("*/*/*/.cursor-plugin/plugin.json")):
        try:
            manifest = read_json(manifest_path)
        except (OSError, ValueError):
            continue
        display_name = normalized_connector_display_name(
            manifest.get("displayName") or manifest.get("name")
        )
        if not display_name:
            continue
        plugin_root = manifest_path.parent.parent
        mcp_servers = manifest.get("mcpServers")
        if isinstance(mcp_servers, str):
            try:
                mcp_doc = read_json(plugin_root / mcp_servers)
            except (OSError, ValueError):
                mcp_doc = {}
            mcp_servers = mcp_doc.get("mcpServers", mcp_doc)
        elif mcp_servers is None and (plugin_root / ".mcp.json").is_file():
            try:
                mcp_doc = read_json(plugin_root / ".mcp.json")
            except (OSError, ValueError):
                mcp_doc = {}
            mcp_servers = mcp_doc.get("mcpServers", mcp_doc)
        if isinstance(mcp_servers, dict):
            for server_id in mcp_servers.keys():
                if isinstance(server_id, str) and server_id.strip():
                    mapping.setdefault(server_id.strip().casefold(), display_name)
    return mapping


def _cursor_project_connector_metadata(session_path: Path) -> tuple[dict[str, str], dict[str, str]]:
    project_root: Path | None = None
    for ancestor in session_path.parents:
        if ancestor.name == "agent-transcripts":
            project_root = ancestor.parent
            break
    if project_root is None:
        return {}, {}
    mcps_root = project_root / "mcps"
    if not mcps_root.is_dir():
        return {}, {}
    by_server_id: dict[str, str] = {}
    by_normalized_name: dict[str, str] = {}
    for child in sorted(mcps_root.iterdir()):
        if not child.is_dir():
            continue
        meta_path = child / "SERVER_METADATA.json"
        if not meta_path.is_file():
            continue
        try:
            meta = read_json(meta_path)
        except (OSError, ValueError):
            continue
        server_id = str(meta.get("serverIdentifier") or "").strip()
        display_name = normalized_connector_display_name(meta.get("serverName"))
        if not server_id or not display_name:
            continue
        by_server_id[server_id.casefold()] = display_name
        by_normalized_name[server_id.casefold()] = display_name
        by_normalized_name[display_name.casefold()] = display_name
    return by_server_id, by_normalized_name


def detect_cursor_session_connectors_by_source_path(
    session_paths: list[Path],
    external_agent_home: Path,
) -> dict[str, list[dict[str, Any]]]:
    """Detect MCP connectors used in Cursor sessions (1:1 with connectors_cur.rs:44-210)."""
    cached_by_id = _cursor_cached_connector_names_by_server_id(external_agent_home)
    result: dict[str, list[dict[str, Any]]] = {}
    for session_path in session_paths:
        if not session_path.is_file():
            continue
        proj_by_id, proj_by_name = _cursor_project_connector_metadata(session_path)
        found: dict[str, str] = {}
        try:
            with session_path.open(encoding="utf-8-sig") as handle:
                for line in handle:
                    stripped = line.strip()
                    if not stripped:
                        continue
                    try:
                        rec = json.loads(stripped)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(rec, dict):
                        continue
                    msg = rec.get("message")
                    contents = msg.get("content") if isinstance(msg, dict) else None
                    if not isinstance(contents, list):
                        continue
                    for block in contents:
                        if not isinstance(block, dict) or block.get("type") != "tool_use":
                            continue
                        tool_name = block.get("name")
                        inp = block.get("input") if isinstance(block.get("input"), dict) else {}
                        resolved_name: str | None = None
                        if tool_name == "CallMcpTool":
                            srv = str(inp.get("server") or "").strip()
                            if srv:
                                resolved_name = (
                                    proj_by_id.get(srv.casefold())
                                    or cached_by_id.get(srv.casefold())
                                )
                        if resolved_name is None:
                            mcp_details = block.get("mcpDetails") or inp.get("mcpDetails")
                            if isinstance(mcp_details, dict):
                                raw_srv = str(mcp_details.get("serverName") or "").strip()
                                if raw_srv:
                                    resolved_name = (
                                        proj_by_name.get(raw_srv.casefold())
                                        or cached_by_id.get(raw_srv.casefold())
                                    )
                        if resolved_name:
                            found.setdefault(resolved_name.casefold(), resolved_name)
        except OSError:
            continue
        if found:
            canonical = str(session_path.resolve())
            result[canonical] = [
                {"name": display_name, "session_count": 1, "source": "session_tool_use"}
                for _k, display_name in sorted(found.items())
            ]
    return result


def aggregate_detected_connectors(
    connectors_by_source_path: dict[str, list[dict[str, Any]]],
) -> list[dict[str, Any]]:
    """Aggregate per-session connector candidates by display name with session counts."""
    counts: dict[str, dict[str, Any]] = {}
    for candidates in connectors_by_source_path.values():
        seen_in_session: set[str] = set()
        for entry in candidates:
            name = str(entry.get("name") or "").strip()
            if not name:
                continue
            key = name.casefold()
            if key in seen_in_session:
                continue
            seen_in_session.add(key)
            existing = counts.get(key)
            if existing is None:
                counts[key] = {
                    "name": name,
                    "session_count": int(entry.get("session_count") or 1),
                    "source": str(entry.get("source") or "session_tool_use"),
                }
            else:
                existing["session_count"] += int(entry.get("session_count") or 1)
    return sorted(counts.values(), key=lambda item: (-item["session_count"], item["name"].casefold()))


def _parse_claude_marketplace_source_entry(
    entry: dict[str, Any],
    base_root: Path,
) -> dict[str, Any] | None:
    raw_source = entry.get("source")
    install_location = str(entry.get("installLocation") or "").strip()
    if isinstance(raw_source, dict):
        src_kind = str(raw_source.get("source") or raw_source.get("type") or "").strip().lower()
        ref = str(raw_source.get("ref") or raw_source.get("branch") or "").strip()
        if src_kind == "github":
            repo = str(raw_source.get("repo") or "").strip()
            if repo:
                return {"source": repo, "descriptor": {"source": "github", "repo": repo, **({"ref": ref} if ref else {})}, "ref_name": ref or None}
        elif src_kind in {"git", "url"}:
            url = str(raw_source.get("url") or "").strip()
            if url:
                return {"source": url, "descriptor": {"source": "git", "url": url, **({"ref": ref} if ref else {})}, "ref_name": ref or None}
        elif src_kind in {"directory", "local"}:
            raw_path = str(raw_source.get("path") or "").strip()
            if raw_path:
                resolved = Path(raw_path).expanduser()
                if not resolved.is_absolute():
                    resolved = (base_root / resolved).resolve()
                return {"source": str(resolved), "descriptor": {"source": "directory", "path": str(resolved)}, "ref_name": None}
    elif isinstance(raw_source, str) and raw_source.strip():
        return {"source": raw_source.strip(), "descriptor": None, "ref_name": None}
    if install_location:
        resolved = Path(install_location).expanduser()
        if not resolved.is_absolute():
            resolved = (base_root / resolved).resolve()
        if resolved.is_dir():
            return {"source": str(resolved), "descriptor": {"source": "directory", "path": str(resolved)}, "ref_name": None}
    return None


def claude_marketplace_import_sources(
    settings: dict[str, Any],
    external_agent_home: Path,
    source_root: Path,
) -> dict[str, dict[str, Any]]:
    """Resolve upstream Claude plugin marketplaces (1:1 with source_cla.rs:44-132)."""
    known_path = external_agent_home / "plugins" / "known_marketplaces.json"
    try:
        known = read_json(known_path)
    except (OSError, ValueError):
        known = {}

    sources: dict[str, dict[str, Any]] = {}
    for name, entry in known.items():
        if isinstance(name, str) and name.strip() and isinstance(entry, dict):
            parsed = _parse_claude_marketplace_source_entry(entry, external_agent_home)
            if parsed is not None:
                sources[name.strip()] = parsed

    extra = settings.get("extraKnownMarketplaces")
    if isinstance(extra, dict):
        for name, entry in extra.items():
            if not isinstance(name, str) or not name.strip() or not isinstance(entry, dict):
                continue
            clean_name = name.strip()
            sources.pop(clean_name, None)
            merged_entry = dict(entry)
            known_entry = known.get(clean_name) if isinstance(known.get(clean_name), dict) else None
            if (
                known_entry is not None
                and merged_entry.get("source") == known_entry.get("source")
                and known_entry.get("installLocation")
            ):
                loc = Path(str(known_entry["installLocation"])).expanduser()
                if not loc.is_absolute():
                    loc = external_agent_home / loc
                merged_entry["installLocation"] = str(loc)
            parsed = _parse_claude_marketplace_source_entry(merged_entry, source_root)
            if parsed is not None:
                sources[clean_name] = parsed

    enabled_plugins = settings.get("enabledPlugins")
    if isinstance(enabled_plugins, dict):
        for plugin_key, enabled in enabled_plugins.items():
            if enabled is not True or not isinstance(plugin_key, str) or "@" not in plugin_key:
                continue
            mkt = plugin_key.rsplit("@", 1)[1].strip()
            if mkt in CLAUDE_OFFICIAL_MARKETPLACES and mkt not in sources:
                repo = CLAUDE_OFFICIAL_MARKETPLACES[mkt]
                sources[mkt] = {
                    "source": repo,
                    "descriptor": {"source": "github", "repo": repo},
                    "ref_name": None,
                }
    return sources


def cursor_cached_marketplace_plugins(external_agent_home: Path) -> list[dict[str, Any]]:
    """Resolve upstream Cursor cached plugin marketplaces (1:1 with source_cur.rs:75-153)."""
    marketplaces_root = external_agent_home / "plugins" / "marketplaces"
    cache_root = external_agent_home / "plugins" / "cache"
    if not marketplaces_root.is_dir() or not cache_root.is_dir():
        return []
    results: list[dict[str, Any]] = []
    for entry in sorted(marketplaces_root.iterdir()):
        if not entry.is_dir():
            continue
        manifest_path = entry / ".cursor-plugin" / "marketplace.json"
        if not manifest_path.is_file():
            continue
        try:
            manifest = read_json(manifest_path)
        except (OSError, ValueError):
            continue
        mkt_name = str(manifest.get("name") or "").strip()
        if not mkt_name:
            continue
        available_plugins = {
            str(p.get("name") or "").strip()
            for p in (manifest.get("plugins") or [])
            if isinstance(p, dict) and str(p.get("name") or "").strip()
        }
        cache_mkt = cache_root / entry.name
        if not cache_mkt.is_dir():
            continue
        plugin_dirs: list[tuple[str, Path]] = []
        for plugin_dir in sorted(cache_mkt.iterdir()):
            if not plugin_dir.is_dir() or plugin_dir.name not in available_plugins:
                continue
            # Cursor cache layout is plugins/cache/<mkt>/<plugin>/<version>/.cursor-plugin/plugin.json
            # or plugins/cache/<mkt>/<plugin>/.cursor-plugin/plugin.json
            if (plugin_dir / ".cursor-plugin" / "plugin.json").is_file():
                plugin_dirs.append((plugin_dir.name, plugin_dir))
            else:
                for ver_dir in sorted(plugin_dir.iterdir()):
                    if ver_dir.is_dir() and (ver_dir / ".cursor-plugin" / "plugin.json").is_file():
                        plugin_dirs.append((plugin_dir.name, ver_dir))
        if plugin_dirs:
            results.append({
                "name": mkt_name,
                "source_dir": entry,
                "plugins": plugin_dirs,
            })
    results.sort(key=lambda item: item["name"])
    return results


# ---------------------------------------------------------------------------
# Claude Cowork local discovery helpers (1:1 with Codex Desktop 26.1123)
# ---------------------------------------------------------------------------


def _safe_plugin_path_segment(value: str) -> bool:
    clean = str(value or "").strip()
    if not clean or clean in {".", ".."}:
        return False
    if "/" in clean or "\\" in clean or ".." in clean or "\x00" in clean:
        return False
    return True


def _read_json_safe(path: Path) -> tuple[dict[str, Any] | None, str | None]:
    try:
        parsed = read_json(path)
    except (OSError, ValueError, TypeError) as exc:
        return None, str(exc)
    if not isinstance(parsed, dict):
        return None, "JSON root must be an object"
    return parsed, None


def _cowork_slug(raw: str, fallback: str = "cowork-item") -> str:
    cleaned = re.sub(r"[^a-z0-9_-]+", "-", str(raw or "").strip().lower()).strip("-")
    return cleaned or fallback


def claude_cowork_user_data_dirs(source_home: Path) -> list[Path]:
    """Return local Claude Desktop / Cowork user-data roots under ``source_home``."""
    candidates: list[Path] = []
    if os.name == "nt":
        candidates.extend([
            source_home / "AppData" / "Local" / "Packages" / "Claude_pzs8sxrjxfjjc" / "LocalCache" / "Roaming" / "Claude",
            source_home / "AppData" / "Roaming" / "Claude",
        ])
    elif sys.platform == "darwin":
        candidates.append(source_home / "Library" / "Application Support" / "Claude")
    else:
        candidates.append(source_home / ".config" / "Claude")
    # Also support direct ~/.claude-cowork for cross-platform & portable installs.
    candidates.append(source_home / ".claude-cowork")
    deduped: list[Path] = []
    seen: set[Path] = set()
    for candidate in candidates:
        resolved = candidate.expanduser()
        if resolved not in seen and resolved.is_dir():
            seen.add(resolved)
            deduped.append(resolved)
    return deduped


def discover_claude_cowork_roots(source_home: Path) -> tuple[list[Path], list[Path]]:
    """Return ``(user_data_dirs, account_org_dirs)`` for local Claude Cowork installs."""
    user_data_dirs = claude_cowork_user_data_dirs(source_home)
    account_org_dirs: list[Path] = []
    seen: set[Path] = set()
    for user_dir in user_data_dirs:
        sessions_root = user_dir / "local-agent-mode-sessions"
        if sessions_root.is_dir():
            for account_dir in sorted(sessions_root.iterdir()):
                if not account_dir.is_dir() or account_dir.name == "skills-plugin":
                    continue
                found_org = False
                for org_dir in sorted(account_dir.iterdir()):
                    if org_dir.is_dir():
                        found_org = True
                        if org_dir not in seen:
                            seen.add(org_dir)
                            account_org_dirs.append(org_dir)
                if not found_org and account_dir not in seen:
                    seen.add(account_dir)
                    account_org_dirs.append(account_dir)
        # Treat direct ~/.claude-cowork or flat user_dir containing cowork files as an org dir too.
        has_direct_cowork = any(
            (user_dir / marker).exists()
            for marker in (
                "cowork_settings.json",
                "cowork_account_settings.json",
                "spaces.json",
                "mcp.json",
                "mcp-servers.json",
                "skills",
                "cowork_plugins",
                "agents",
                "CLAUDE.md",
            )
        )
        if has_direct_cowork and user_dir not in seen:
            seen.add(user_dir)
            account_org_dirs.append(user_dir)
    return user_data_dirs, account_org_dirs


def claude_cowork_settings(account_org_dirs: list[Path]) -> tuple[Path | None, dict[str, Any]]:
    """Load merged Claude Cowork settings from ``cowork_account_settings.json`` and ``cowork_settings.json``."""
    merged: dict[str, Any] = {}
    primary_path: Path | None = None
    for filename in ("cowork_account_settings.json", "cowork_settings.json", "settings.json"):
        for org_dir in reversed(account_org_dirs):
            candidate = org_dir / filename
            if not candidate.is_file():
                continue
            parsed = read_json(candidate)
            if isinstance(parsed, dict) and parsed:
                merge_objects(merged, parsed)
                primary_path = candidate
    return primary_path, merged


def claude_cowork_mcp(
    user_data_dirs: list[Path],
    account_org_dirs: list[Path],
    settings: dict[str, Any],
) -> list[tuple[Path, str, dict[str, Any]]]:
    """Discover Claude Cowork MCP servers from mcp.json, mcp-servers.json, and claude_desktop_config.json."""
    disabled_names: set[str] = set()
    for field_name in ("disabledMcpjsonServers", "disabledMcpServers"):
        raw_disabled = settings.get(field_name)
        if isinstance(raw_disabled, list):
            disabled_names.update(
                str(name).strip() for name in raw_disabled if isinstance(name, str) and str(name).strip()
            )
    candidates: list[Path] = []
    for org_dir in account_org_dirs:
        candidates.extend([org_dir / "mcp.json", org_dir / "mcp-servers.json"])
    for user_dir in user_data_dirs:
        candidates.append(user_dir / "claude_desktop_config.json")
    seen_paths: set[Path] = set()
    result: dict[str, tuple[Path, str, dict[str, Any]]] = {}
    for path in candidates:
        if path in seen_paths or not path.is_file():
            continue
        seen_paths.add(path)
        doc = read_json(path)
        servers: dict[str, Any] = {}
        for key in ("mcp_servers", "mcpServers"):
            raw_map = doc.get(key)
            if isinstance(raw_map, dict):
                servers.update(raw_map)
        for name, raw in servers.items():
            if not isinstance(raw, dict):
                raise ValueError(f"{path}: MCP server {name!r} must be an object")
            if raw.get("disabled") is True or raw.get("enabled") is False or name in disabled_names:
                continue
            result[name] = (path, name, mcp_server_value(raw))
    return list(result.values())


def claude_cowork_skills_and_plugins(
    user_data_dirs: list[Path],
    account_org_dirs: list[Path],
) -> tuple[list[tuple[str, Path]], list[dict[str, Any]]]:
    """Discover loose skills and plugin bundles from Claude Cowork directories."""
    loose_skills: dict[str, tuple[str, Path]] = {}
    plugin_bundles: dict[Path, dict[str, Any]] = {}

    def _find_plugin_manifest(skill_dir: Path, stop_root: Path) -> tuple[Path, Path] | None:
        current = skill_dir
        while True:
            for rel in (".codex-plugin/plugin.json", ".claude-plugin/plugin.json"):
                manifest = current / rel
                if manifest.is_file():
                    return current, manifest
            if current == stop_root or current.parent == current:
                break
            current = current.parent
        return None

    scan_roots: list[tuple[Path, set[str]]] = []
    for org_dir in account_org_dirs:
        for sub in ("rpm", "skills", "cowork_plugins", ".local-plugins", ".remote-plugins"):
            root = org_dir / sub
            if root.is_dir():
                scan_roots.append((root, set()))
        # Check skills-plugin/<org>/<account> built-in exclusions
        org_name = org_dir.name
        acct_name = org_dir.parent.name
        for user_dir in user_data_dirs:
            skills_plugin_dir = user_dir / "local-agent-mode-sessions" / "skills-plugin" / org_name / acct_name
            if skills_plugin_dir.is_dir():
                skip_ids: set[str] = set()
                manifest_doc, _manifest_err = _read_json_safe(skills_plugin_dir / "manifest.json")
                for entry in (manifest_doc or {}).get("skills") or []:
                    if isinstance(entry, dict) and entry.get("creatorType") == "anthropic":
                        skill_id = str(entry.get("skillId") or "").strip()
                        if skill_id:
                            skip_ids.add(skill_id)
                scan_roots.append((skills_plugin_dir, skip_ids))

    for scan_root, skip_ids in scan_roots:
        for skill_md in sorted(scan_root.rglob("SKILL.md")):
            skill_dir = skill_md.parent
            if skill_dir.name in skip_ids or skill_dir.name.lower() == ".trash":
                continue
            found_plugin = _find_plugin_manifest(skill_dir, scan_root)
            if found_plugin is not None:
                plugin_root, manifest_path = found_plugin
                if plugin_root not in plugin_bundles:
                    manifest, manifest_error = _read_json_safe(manifest_path)
                    plugin_name = _cowork_slug(
                        str((manifest or {}).get("name") or plugin_root.name),
                        fallback="cowork-plugin",
                    )
                    plugin_bundles[plugin_root] = {
                        "name": plugin_name,
                        "plugin_root": plugin_root,
                        "manifest_path": manifest_path,
                        "manifest": manifest or {},
                        "manifest_error": manifest_error,
                    }
            else:
                slug = _cowork_slug(skill_dir.name, fallback="cowork-skill")
                loose_skills.setdefault(slug, (skill_dir.name, skill_dir))

    # Also detect plugin manifests even if they have commands/hooks/mcp without SKILL.md
    for org_dir in account_org_dirs:
        for sub in ("cowork_plugins", ".local-plugins", ".remote-plugins"):
            sub_root = org_dir / sub
            if not sub_root.is_dir():
                continue
            for rel in (".codex-plugin/plugin.json", ".claude-plugin/plugin.json"):
                for manifest_path in sorted(sub_root.rglob(rel)):
                    plugin_root = manifest_path.parent.parent
                    if plugin_root not in plugin_bundles:
                        manifest, manifest_error = _read_json_safe(manifest_path)
                        plugin_name = _cowork_slug(
                            str((manifest or {}).get("name") or plugin_root.name),
                            fallback="cowork-plugin",
                        )
                        plugin_bundles[plugin_root] = {
                            "name": plugin_name,
                            "plugin_root": plugin_root,
                            "manifest_path": manifest_path,
                            "manifest": manifest or {},
                            "manifest_error": manifest_error,
                        }

    return list(loose_skills.values()), list(plugin_bundles.values())


def claude_cowork_spaces(account_org_dirs: list[Path]) -> list[dict[str, Any]]:
    """Read Claude Cowork space definitions (folders & project instructions) from ``spaces.json``."""
    spaces: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for org_dir in account_org_dirs:
        spaces_path = org_dir / "spaces.json"
        if not spaces_path.is_file():
            continue
        raw = json.loads(spaces_path.read_text(encoding="utf-8-sig"))
        entries = raw if isinstance(raw, list) else raw.get("spaces", []) if isinstance(raw, dict) else []
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            space_id = str(entry.get("id") or "").strip()
            if space_id and space_id in seen_ids:
                continue
            if space_id:
                seen_ids.add(space_id)
            folders: list[str] = []
            for key in ("folders", "userSelectedFolders"):
                raw_folders = entry.get(key)
                if not isinstance(raw_folders, list):
                    continue
                for folder in raw_folders:
                    folder_path = folder if isinstance(folder, str) else folder.get("path") if isinstance(folder, dict) else None
                    if isinstance(folder_path, str) and folder_path.strip() and folder_path.strip() not in folders:
                        folders.append(folder_path.strip())
            spaces.append({
                "id": space_id,
                "name": str(entry.get("name") or entry.get("title") or space_id or "Cowork space").strip(),
                "instructions": str(entry.get("instructions") or "").strip(),
                "folders": folders,
                "source_path": spaces_path,
            })
    return spaces
