from __future__ import annotations

import hashlib

from backend.commands.catalog import get_composer_command_catalog


def test_builtin_command_arguments_are_unambiguous() -> None:
    permissions = next(
        command
        for command in get_composer_command_catalog()
        if command.get("command") == "permissions"
    )
    arguments = permissions.get("args") or []
    values = [str(argument["value"]).casefold() for argument in arguments]
    assert len(values) == len(set(values))
    assert {"confirm", "diff", "auto", "rules list"}.issubset(values)


def test_builtin_init_embeds_the_pinned_source_contributor_prompt():
    init = next(command for command in get_composer_command_catalog() if command.get("command") == "init")
    assert hashlib.sha256(init["template"].encode()).hexdigest() == "70dfe903081ca894fbec7d80b40da2b5560a6106422fdfd0db2907dc9f5aa525"
    assert "AGENTS.md" in init["description"]
    assert ".minicode/INSTRUCTIONS.md" not in init["template"]
