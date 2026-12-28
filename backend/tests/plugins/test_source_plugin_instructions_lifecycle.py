"""Native Apps/Plugins world-state scenarios, before captured runtime wiring."""
from __future__ import annotations

from copy import deepcopy
import json

import pytest

from backend.agent.plugin_instructions import (
    APPS_BODY, APPS_SECTION, PLUGINS_INTRO, PLUGINS_USAGE,
    PLUGINS_REMOVAL_BODY, PLUGINS_REPLACEMENT_PREFIX, PLUGINS_RETIRED_SECTION,
    PLUGINS_SECTION, render_apps_usage_transition, render_plugins_usage_transition,
    render_explicit_plugin_instructions, resolve_generic_plugin_messages,
    resolve_selected_plugin_messages,
)


def resolved(intro=None, usage=None):
    return resolve_generic_plugin_messages({"plugins": {"generic": {
        "intro": intro, "usage_instructions": usage}}})


def fragment(body, *, marker=PLUGINS_SECTION, role="developer"):
    return {"role": role, "content": [{"type": "input_text", "text": f"<{marker}>{body}</{marker}>"}]}


def plugin_body(intro, usage):
    return f"\n## Plugins\n{intro}\n### How to use plugins\n{usage}\n"


@pytest.mark.parametrize("intro,usage,intro_expected,usage_expected,override", [
    (None, None, PLUGINS_INTRO, PLUGINS_USAGE, False),
    ("", " \n\t", PLUGINS_INTRO, PLUGINS_USAGE, False),
    ("Intro", None, "Intro", PLUGINS_USAGE, True),
    (None, "Usage\r\n", PLUGINS_INTRO, "Usage\r\n", True),
    ("é" * 250, "é" * 1000, "é" * 250, "é" * 1000, True),
    ("é" * 251, "é" * 1001, PLUGINS_INTRO, PLUGINS_USAGE, False),
    ("Intro\x00", "Usage", PLUGINS_INTRO, "Usage", True),
    ("Intro", "Usage\x7f", "Intro", PLUGINS_USAGE, True),
    ("<plugins_instructions>", "Usage", PLUGINS_INTRO, "Usage", True),
    ("Intro", "</recommended_plugins>", "Intro", PLUGINS_USAGE, True),
    ("Intro\ud800", "Usage", PLUGINS_INTRO, "Usage", True),
    ("Intro\u2028", "Usage\t\r\n", "Intro\u2028", "Usage\t\r\n", True),
])
def test_source_literal_fields_fall_back_independently_and_preserve_valid_bytes(intro, usage, intro_expected, usage_expected, override):
    result = resolved(intro, usage)
    assert result.intro == intro_expected
    assert result.usage_instructions == usage_expected
    assert result.catalog_override is override
    assert result.body == plugin_body(intro_expected, usage_expected)


@pytest.mark.parametrize("previous,retained,available,emits", [
    (None, False, False, False), (None, False, True, True),
    (False, True, True, True), (True, True, True, False),
    (True, True, False, False), (None, True, True, False),
    (True, False, True, True), (False, False, False, False),
])
def test_source_apps_boolean_lifecycle_restores_only_missing_retained_guidance(previous, retained, available, emits):
    snapshot = None if previous is None else {APPS_SECTION: previous}
    history = [fragment(APPS_BODY, marker=APPS_SECTION)] if retained else []
    current, update = render_apps_usage_transition(available, snapshot, history)
    assert current is available
    assert update == (f"<{APPS_SECTION}>{APPS_BODY}</{APPS_SECTION}>" if emits else None)
    assert "app://{connector_id}" in APPS_BODY
    assert "`codex_apps` MCP" in APPS_BODY


def test_source_catalog_changes_fall_back_and_retire_without_rewriting_history():
    bundled = plugin_body(PLUGINS_INTRO, PLUGINS_USAGE)
    a, b = plugin_body("Intro A", "Usage A"), plugin_body("Intro B", "Usage B")
    rows = [
        (True, "Intro A", "Usage A", a),
        (True, "Intro A", "Usage A", None),
        (True, "Intro B", "Usage B", PLUGINS_REPLACEMENT_PREFIX + b),
        (True, "", " \n", PLUGINS_REPLACEMENT_PREFIX + bundled),
        (True, "x" * 501, "y" * 2001, None),
        (True, None, None, None),
        (False, None, None, None),
        (True, None, None, bundled),
        (False, "Intro B", "Usage B", PLUGINS_REMOVAL_BODY),
        (False, "Intro B", "Usage B", None),
        (True, "Intro B", "Usage B", b),
        (False, "Intro B", "Usage B", PLUGINS_REMOVAL_BODY),
        (True, "", "", bundled),
        (True, "Intro A", "Usage A", PLUGINS_REPLACEMENT_PREFIX + a),
    ]
    history, previous = [], None
    for available, intro, usage, expected in rows:
        frozen = deepcopy(history)
        current, update = render_plugins_usage_transition(available, resolved(intro, usage), previous, history)
        assert history == frozen
        assert update == (f"<{PLUGINS_SECTION}>{expected}</{PLUGINS_SECTION}>" if expected else None)
        if not available:
            assert current[PLUGINS_SECTION] is False
            if expected == PLUGINS_REMOVAL_BODY:
                assert current[PLUGINS_RETIRED_SECTION] == {"catalog": True}
        else:
            assert PLUGINS_RETIRED_SECTION not in current
        previous = json.loads(json.dumps(current))
        if update is not None:
            history.append({"role": "developer", "content": update})


def test_catalog_text_equal_to_bundled_changes_provenance_without_duplicating_guidance():
    bundled = resolved()
    previous, update = render_plugins_usage_transition(True, bundled, None, [])
    history = [{"role": "developer", "content": update}]
    catalog = resolved(PLUGINS_INTRO, PLUGINS_USAGE)
    current, duplicate = render_plugins_usage_transition(True, catalog, previous, history)
    assert duplicate is None
    assert current[PLUGINS_SECTION]["catalog"] is True
    assert current[PLUGINS_SECTION]["instructions"] == previous[PLUGINS_SECTION]["instructions"]
    retired, removal = render_plugins_usage_transition(False, catalog, current, history)
    assert removal == f"<{PLUGINS_SECTION}>{PLUGINS_REMOVAL_BODY}</{PLUGINS_SECTION}>"
    assert retired == {PLUGINS_SECTION: False, PLUGINS_RETIRED_SECTION: {"catalog": True}}


def test_retained_text_recovers_snapshots_and_repairs_lost_latest_update():
    history, previous = [], None
    for available, intro, usage in [(True, "Intro A", "Usage A"),
        (True, "Intro B", "Usage B"), (False, "Intro B", "Usage B"),
        (True, "Intro B", "Usage B\r\n"), (True, "Intro B", "Usage B\n"),
        (True, "", "")]:
        wording = resolved(intro, usage)
        current, update = render_plugins_usage_transition(available, wording, previous, history)
        assert update is not None
        latest = [{"role": "developer", "content": update}]
        for saved in (None, {PLUGINS_SECTION: True}, json.loads(json.dumps(current))):
            assert render_plugins_usage_transition(available, wording, saved, latest)[1] is None
        if history:
            assert render_plugins_usage_transition(available, wording, current, history)[1] is not None
        history.extend(latest)
        previous = current


@pytest.mark.parametrize("role,prefix,uppercase,emits", [
    ("developer", "", False, False), ("user", "", False, True),
    ("assistant", "", False, True), ("developer", "Quoted example: ", False, True),
    ("developer", "\u2000\r\n", True, False), ("developer", "\x1c", False, True),
])
def test_retained_guidance_requires_complete_developer_fragment_with_native_ascii_case_matching(role, prefix, uppercase, emits):
    wording = resolved("Catalog intro", "Catalog usage")
    previous, text = render_plugins_usage_transition(True, wording, None, [])
    if uppercase:
        text = text.replace("<plugins_instructions>", "<PLUGINS_INSTRUCTIONS>").replace("</plugins_instructions>", "</PLUGINS_INSTRUCTIONS>")
    history = [{"role": role, "content": prefix + text}]
    update = render_plugins_usage_transition(True, wording, previous, history)[1]
    assert (update is not None) is emits


def test_legacy_false_snapshot_does_not_hide_retained_catalog_or_lost_retirement():
    wording = resolved("Intro", "Usage")
    prior = {PLUGINS_SECTION: False}
    retained = [fragment(plugin_body("Intro", "Usage"))]
    retired, removal = render_plugins_usage_transition(False, resolved(), prior, retained)
    assert removal == f"<{PLUGINS_SECTION}>{PLUGINS_REMOVAL_BODY}</{PLUGINS_SECTION}>"
    assert retired[PLUGINS_RETIRED_SECTION] == {"catalog": True}
    assert render_plugins_usage_transition(False, resolved(), retired, retained)[1] == removal
    history = [*retained, {"role": "developer", "content": removal}]
    assert render_plugins_usage_transition(False, resolved(), retired, history)[1] is None
    assert render_plugins_usage_transition(True, wording, retired, history)[1] == retained[0]["content"][0]["text"]


def test_crlf_hash_is_literal_and_cold_replay_keeps_message_byte_identity():
    lf, crlf = resolved("Intro", "Usage\n"), resolved("Intro", "Usage\r\n")
    before, update = render_plugins_usage_transition(True, lf, None, [])
    history = [{"role": "developer", "content": update}]
    after, replacement = render_plugins_usage_transition(True, crlf, before, history)
    assert after[PLUGINS_SECTION]["instructions"] != before[PLUGINS_SECTION]["instructions"]
    assert replacement == f"<{PLUGINS_SECTION}>{PLUGINS_REPLACEMENT_PREFIX}{plugin_body('Intro', 'Usage' + chr(13) + chr(10))}</{PLUGINS_SECTION}>"
    history.append({"role": "developer", "content": replacement})
    saved = json.loads(json.dumps({"snapshot": after, "history": history}))
    frozen = deepcopy(saved)
    assert render_plugins_usage_transition(True, crlf, saved["snapshot"], saved["history"])[1] is None
    assert saved == frozen


def test_selected_plugin_uses_manifest_namespace_and_apps_search_guidance():
    plugin = {"display_name": "Acme Developer Tools", "plugin_namespace": "acme.tools", "has_skills": True}
    skills_only = render_explicit_plugin_instructions(plugin, [], [])
    assert "`acme.tools:`" in skills_only
    assert "tool_search" not in skills_only
    apps_only = render_explicit_plugin_instructions({"display_name": "Adobe"}, [], ["Adobe"])
    assert apps_only == (
        "Capabilities from the `Adobe` plugin:\n"
        "- For the user request that explicitly selected this plugin, and only for that request, if `tool_search` is available and an app from this plugin may help, search for its tools before falling back to unrelated or built-in tools.\n"
        "- Apps from this plugin available in this session: `Adobe`.\n"
        "Use these plugin-associated capabilities to help solve the task."
    )
    assert render_explicit_plugin_instructions({"display_name": "empty"}, [], []) is None


@pytest.mark.parametrize("value", ["missing placeholder", "Name {{ plugin_name }} {{ plugin_name }}",
    "Name {{ plugin_name }} {other}", "Name {{ plugin_name }}\n", "Name {{ plugin_name }}\u2028",
    "x" * 500 + "{{ plugin_name }}", "Name {{ plugin_name }}<plugins_instructions>"])
def test_selected_templates_require_exactly_one_fact_placeholder_and_safe_literal_framing(value):
    bundled = resolve_selected_plugin_messages()
    selected = resolve_selected_plugin_messages({"plugins": {"selected": {"intro": value,
        "closing": "Literal {{ plugin_name }} closing"}}})
    assert selected.intro == bundled.intro
    assert selected.closing == "Literal {{ plugin_name }} closing"


def test_selected_templates_insert_runtime_facts_once_and_keep_literal_fields():
    messages = {"plugins": {"selected": {"intro": "Selected {{ plugin_name }}.",
        "search_tools": "Search wording {{literal}}.\r\n", "skill_namespace": "Skills {{ skill_namespace }}.",
        "apps": "Apps {{ apps }}.", "mcp_servers": "Servers {{ mcp_servers }}.",
        "closing": "Closing {{literal}}."}}}
    plugin = {"display_name": "Name {{ apps }}", "plugin_namespace": "namespace{{ plugin_name }}", "has_skills": True}
    output = render_explicit_plugin_instructions(plugin, ["server{{ apps }}"], ["app{{ mcp_servers }}"], model_messages=messages)
    assert output == "Selected Name {{ apps }}.\nSearch wording {{literal}}.\r\n\nSkills namespace{{ plugin_name }}.\nApps `app{{ mcp_servers }}`.\nServers `server{{ apps }}`.\nClosing {{literal}}."


@pytest.mark.parametrize("suffix", ["é" * 250, "\r\nLiteral omission {{literal}}"])
def test_selected_plugin_bounds_utf8_at_4kib_and_preserves_exact_catalog_omission(suffix):
    messages = {"plugins": {"selected": {"omitted": suffix}}}
    output = render_explicit_plugin_instructions({"display_name": "plugin"}, [], ["🦀" * 2000], model_messages=messages)
    expected_suffix = suffix if suffix.startswith(("\n", "\r\n")) else "\n" + suffix
    assert len(output.encode("utf-8")) <= 4096
    assert output.endswith(expected_suffix)
    assert "🦀" in output
    assert output.encode("utf-8").decode("utf-8") == output


def test_simplified_selected_plugin_hint_uses_source_eligibility_and_truncation_suffix():
    assert render_explicit_plugin_instructions({"display_name": "empty"}, [], [], simplified_selection_hints=True) is None
    assert render_explicit_plugin_instructions({"display_name": "plugin", "has_skills": True}, [], [], simplified_selection_hints=True) == (
        "The user selected the `plugin` plugin. Use its available skills and tools to complete this request.")
    output = render_explicit_plugin_instructions({"display_name": "🦀" * 2000}, ["server"], [], simplified_selection_hints=True)
    assert len(output.encode("utf-8")) <= 4096
    assert output.endswith("\n[Plugin selection truncated to fit the context limit.]")
