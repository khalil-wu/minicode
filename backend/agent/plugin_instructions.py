"""Apps/Plugins contextual fragments and retained-history lifecycle from Codex.

Reference 37103d7f: prompts/model_messages/plugins.rs and
core/context/{apps,available_plugins,world_state/*}_instructions.rs.
Capability eligibility belongs to the captured MCP runtime, not this renderer.
"""
from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
import hashlib
import json
import unicodedata
from typing import Any


APPS_SECTION = "apps_instructions"
PLUGINS_SECTION = "plugins_instructions"
PLUGINS_RETIRED_SECTION = "plugins_instructions_catalog_retired"
APPS_CONTENT_KIND = "apps.instructions"
PLUGINS_CONTENT_KIND = "plugins.usage_instructions"
APPS_BODY = (
    "\n## Apps (Connectors)\n"
    "Apps (Connectors) can be explicitly triggered in user messages in the format `[$app-name](app://{connector_id})`. Apps can also be implicitly triggered as long as the context suggests usage of available apps.\n"
    "An app is equivalent to a set of MCP tools within the `codex_apps` MCP.\n"
    "An installed app's MCP tools are either provided to you already, or can be lazy-loaded through the `tool_search` tool. If `tool_search` is available, the apps that are searchable by `tools_search` will be listed by it.\n"
    "Do not additionally call list_mcp_resources or list_mcp_resource_templates for apps.\n"
)
PLUGINS_INTRO = "A plugin is a local bundle of skills, MCP servers, and apps."
PLUGINS_USAGE = (
    "- Skill naming: If a plugin contributes skills, those skill entries are prefixed with `plugin_name:` in the Skills list.\n"
    "- MCP naming: Plugin-provided MCP tools keep standard MCP identifiers such as `mcp__server__tool`; use tool provenance to tell which plugin they come from.\n"
    "- Trigger rules: If the user explicitly names a plugin, prefer capabilities associated with that plugin for that turn.\n"
    "- Relationship to capabilities: Plugins are not invoked directly. Use their underlying skills, MCP tools, and app tools to help solve the task.\n"
    "- Relevance: Determine what a plugin can help with from explicit user mention or from the plugin-associated skills, MCP tools, and apps exposed elsewhere in this turn.\n"
    "- Missing/blocked: If the user requests a plugin that does not have relevant callable capabilities for the task, say so briefly and continue with the best fallback."
)
PLUGINS_REPLACEMENT_PREFIX = "\nThese plugin usage instructions replace all previously provided plugin usage instructions.\n\n"
PLUGINS_REMOVAL_BODY = "\nThe previously provided plugin usage instructions no longer apply.\n"
_ABSENT = object()
_UNKNOWN = object()
_RUST_WHITESPACE = "\t\n\v\f\r \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
_ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


@dataclass(frozen=True, slots=True)
class ResolvedGenericPluginMessages:
    intro: str
    usage_instructions: str
    catalog_override: bool

    @property
    def body(self) -> str:
        return f"\n## Plugins\n{self.intro}\n### How to use plugins\n{self.usage_instructions}\n"


@dataclass(frozen=True, slots=True)
class ResolvedSelectedPluginMessages:
    intro: str
    search_tools: str
    skill_namespace: str
    apps: str
    mcp_servers: str
    closing: str
    omitted: str


_SELECTED_INTRO = "Capabilities from the `{{ plugin_name }}` plugin:"
_SELECTED_SEARCH_TOOLS = (
    "- For the user request that explicitly selected this plugin, and only for that "
    "request, if `tool_search` is available and an app from this plugin may help, "
    "search for its tools before falling back to unrelated or built-in tools."
)
_SELECTED_SKILL_NAMESPACE = "- Skills from this plugin are prefixed with `{{ skill_namespace }}:`."
_SELECTED_APPS = "- Apps from this plugin available in this session: {{ apps }}."
_SELECTED_MCP_SERVERS = "- MCP servers from this plugin available in this session: {{ mcp_servers }}."
_SELECTED_CLOSING = "Use these plugin-associated capabilities to help solve the task."
_SELECTED_OMITTED = "\n- Additional plugin capabilities omitted to fit the context limit."


def _literal(value: Any, fallback: str, max_bytes: int) -> tuple[str, bool]:
    if not isinstance(value, str) or not value.strip(_RUST_WHITESPACE):
        return fallback, False
    try:
        within_limit = len(value.encode("utf-8")) <= max_bytes
    except UnicodeEncodeError:
        within_limit = False
    if (not within_limit
        or any(unicodedata.category(char) == "Cc" and char not in "\n\r\t" for char in value)
        or any(marker in value for marker in ("<plugins_instructions>", "</plugins_instructions>",
            "<recommended_plugins>", "</recommended_plugins>"))):
        return fallback, False
    return value, True


def resolve_generic_plugin_messages(model_messages: Any = None) -> ResolvedGenericPluginMessages:
    plugins = model_messages.get("plugins") if isinstance(model_messages, Mapping) else None
    generic = plugins.get("generic") if isinstance(plugins, Mapping) else None
    generic = generic if isinstance(generic, Mapping) else {}
    intro, intro_override = _literal(generic.get("intro"), PLUGINS_INTRO, 500)
    usage, usage_override = _literal(generic.get("usage_instructions"), PLUGINS_USAGE, 2_000)
    return ResolvedGenericPluginMessages(intro, usage, intro_override or usage_override)


def _template(value: Any, fallback: str, placeholder: str) -> str:
    text, override = _literal(value, fallback, 500)
    if not override or placeholder not in text:
        return fallback
    before, after = text.split(placeholder, 1)
    if (any(unicodedata.category(char) == "Cc" or char in "\u2028\u2029" for char in text)
        or any(char in before or char in after for char in "{}")):
        return fallback
    return text


def resolve_selected_plugin_messages(model_messages: Any = None) -> ResolvedSelectedPluginMessages:
    plugins = model_messages.get("plugins") if isinstance(model_messages, Mapping) else None
    selected = plugins.get("selected") if isinstance(plugins, Mapping) else None
    selected = selected if isinstance(selected, Mapping) else {}
    return ResolvedSelectedPluginMessages(
        _template(selected.get("intro"), _SELECTED_INTRO, "{{ plugin_name }}"),
        _literal(selected.get("search_tools"), _SELECTED_SEARCH_TOOLS, 500)[0],
        _template(selected.get("skill_namespace"), _SELECTED_SKILL_NAMESPACE, "{{ skill_namespace }}"),
        _template(selected.get("apps"), _SELECTED_APPS, "{{ apps }}"),
        _template(selected.get("mcp_servers"), _SELECTED_MCP_SERVERS, "{{ mcp_servers }}"),
        _literal(selected.get("closing"), _SELECTED_CLOSING, 500)[0],
        _literal(selected.get("omitted"), _SELECTED_OMITTED, 500)[0],
    )


def _bound_explicit_instructions(rendered: str, suffix: str) -> str:
    encoded = rendered.encode("utf-8")
    if len(encoded) <= 4 * 1024:
        return rendered
    prefix_size = max(0, 4 * 1024 - len(suffix.encode("utf-8")))
    return encoded[:prefix_size].decode("utf-8", errors="ignore") + suffix


def render_explicit_plugin_instructions(plugin: Mapping[str, Any],
    available_mcp_servers: Iterable[str], available_apps: Iterable[str], *,
    simplified_selection_hints: bool = False, model_messages: Any = None) -> str | None:
    servers, apps = tuple(available_mcp_servers), tuple(available_apps)
    display_name = plugin["display_name"]
    has_skills = bool(plugin.get("has_skills"))
    if simplified_selection_hints:
        return (_bound_explicit_instructions(
            f"The user selected the `{display_name}` plugin. Use its available skills and tools to complete this request.",
            "\n[Plugin selection truncated to fit the context limit.]")
            if has_skills or apps or servers else None)
    messages = resolve_selected_plugin_messages(model_messages)
    lines = [messages.intro.replace("{{ plugin_name }}", display_name)]
    if apps:
        lines.append(messages.search_tools)
    if has_skills:
        namespace = plugin.get("plugin_namespace")
        namespace = namespace if namespace is not None else display_name
        lines.append(messages.skill_namespace.replace("{{ skill_namespace }}", namespace))
    if apps:
        lines.append(messages.apps.replace("{{ apps }}", ", ".join(f"`{app}`" for app in apps)))
    if servers:
        lines.append(messages.mcp_servers.replace("{{ mcp_servers }}", ", ".join(f"`{server}`" for server in servers)))
    if len(lines) == 1:
        return None
    lines.append(messages.closing)
    suffix = messages.omitted if messages.omitted.startswith(("\n", "\r\n")) else "\n" + messages.omitted
    return _bound_explicit_instructions("\n".join(lines), suffix)


def _texts(item: Any) -> Iterable[str]:
    content = item.get("content") if isinstance(item, Mapping) else getattr(item, "content", None)
    if isinstance(content, str):
        yield content
    elif isinstance(content, list):
        for part in content:
            if isinstance(part, Mapping) and part.get("type") == "input_text" and isinstance(part.get("text"), str):
                yield part["text"]


def _retained_body(history: Iterable[Any], marker: str) -> str | None:
    opening, closing = f"<{marker}>", f"</{marker}>"
    for item in reversed(tuple(history)):
        role = item.get("role") if isinstance(item, Mapping) else getattr(item, "role", None)
        if role != "developer":
            continue
        for text in reversed(tuple(_texts(item))):
            text = text.strip(_RUST_WHITESPACE)
            if (text[:len(opening)].translate(_ASCII_LOWER) == opening
                and text[-len(closing):].translate(_ASCII_LOWER) == closing):
                return text[len(opening):-len(closing)]
    return None


def _previous(snapshot: Mapping[str, Any] | None, section: str, retained_body: str | None) -> Any:
    if snapshot is not None and section in snapshot:
        if retained_body is None:
            return _ABSENT
        previous = snapshot[section]
        if (section == PLUGINS_SECTION and previous is False
            and isinstance(snapshot.get(PLUGINS_RETIRED_SECTION), Mapping)
            and "instructions" not in snapshot[PLUGINS_RETIRED_SECTION]
            and snapshot[PLUGINS_RETIRED_SECTION].get("catalog") is True):
            return snapshot[PLUGINS_RETIRED_SECTION]
        return previous
    return _UNKNOWN if retained_body is not None else _ABSENT


def _fingerprint(text: str) -> str:
    # WorldStateHash::from_json(Value::String), preserving literal CRLF bytes.
    literal = json.dumps(text, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha1(literal.encode("utf-8")).hexdigest()


def render_apps_usage_transition(available: bool, snapshot: Mapping[str, Any] | None,
    history: Iterable[Any]) -> tuple[bool, str | None]:
    retained = _retained_body(history, APPS_SECTION)
    previous = _previous(snapshot, APPS_SECTION, retained)
    text = None if not available or previous is True or previous is _UNKNOWN else f"<{APPS_SECTION}>{APPS_BODY}</{APPS_SECTION}>"
    return available, text


def render_plugins_usage_transition(available: bool, resolved: ResolvedGenericPluginMessages,
    snapshot: Mapping[str, Any] | None, history: Iterable[Any]) -> tuple[dict[str, Any], str | None]:
    retained_body = _retained_body(history, PLUGINS_SECTION)
    previous = _previous(snapshot, PLUGINS_SECTION, retained_body)
    bundled = resolve_generic_plugin_messages().body
    instructions = resolved.body if available else None
    current_hash = _fingerprint(instructions) if instructions is not None else None
    catalog = resolved.catalog_override
    if previous is _ABSENT or previous is False:
        previous_hash, previous_catalog = None, False
    elif isinstance(previous, Mapping) and isinstance(previous.get("catalog"), bool):
        previous_hash, previous_catalog = previous.get("instructions"), previous["catalog"]
    else:
        previous_hash, previous_catalog = _fingerprint(bundled), False
    if previous is not _ABSENT and retained_body is not None:
        retained = None if retained_body == PLUGINS_REMOVAL_BODY else retained_body.removeprefix(PLUGINS_REPLACEMENT_PREFIX)
        retained_catalog = retained != bundled
        if previous_hash is not None or previous_catalog or catalog or retained_catalog:
            previous_hash = _fingerprint(retained) if retained is not None else None
            previous_catalog |= retained_catalog
    if available:
        current = {PLUGINS_SECTION: {"instructions": current_hash, "catalog": catalog}}
    elif previous_catalog or (catalog and previous_hash is not None):
        current = {PLUGINS_SECTION: False, PLUGINS_RETIRED_SECTION: {"catalog": True}}
    else:
        current = {PLUGINS_SECTION: False}
    if previous_hash == current_hash:
        return current, None
    if instructions is not None:
        body = PLUGINS_REPLACEMENT_PREFIX + instructions if previous_hash is not None else instructions
    elif previous_hash is not None and (previous_catalog or catalog):
        body = PLUGINS_REMOVAL_BODY
    else:
        return current, None
    return current, f"<{PLUGINS_SECTION}>{body}</{PLUGINS_SECTION}>"
