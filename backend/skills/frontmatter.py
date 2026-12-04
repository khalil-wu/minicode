"""SKILL.md metadata shared by discovery and installation."""

from __future__ import annotations

import re
from copy import deepcopy
from functools import lru_cache
from typing import Any

import yaml


@lru_cache(maxsize=256)
def _parse_yaml_contents(contents: str):
    return yaml.safe_load(contents)


def parse_skill_yaml(contents: str):
    """Reuse unchanged syntax while every catalog owns its decoded metadata."""
    return deepcopy(_parse_yaml_contents(contents))


def _repair_frontmatter_scalar_fields(frontmatter: str) -> str | None:
    """Line-oriented Codex scalar repair (codex-rs/skills/src/parser.rs:98-181).

    Quotes unquoted prose scalars containing ': ' or invalid flow-like prefixes
    ('[', '{', '@', '`') while preserving block scalars and letting unrelated
    invalid YAML fail normally.
    """
    changed = False
    block_scalar_indent: int | None = None
    repaired_lines: list[str] = []

    for line in frontmatter.splitlines():
        indent = len(line) - len(line.lstrip(" "))
        if block_scalar_indent is not None:
            if not line.strip() or indent > block_scalar_indent:
                repaired_lines.append(line)
                continue
            block_scalar_indent = None

        if ":" not in line:
            repaired_lines.append(line)
            continue
        key, value = line.split(":", 1)
        if not key.strip() or (value and not value[0].isspace()):
            repaired_lines.append(line)
            continue

        trimmed_start = value.lstrip()
        leading_whitespace = value[: len(value) - len(trimmed_start)]
        scalar = trimmed_start
        comment = ""
        for idx, ch in enumerate(trimmed_start):
            if ch == "#" and (idx == 0 or trimmed_start[idx - 1].isspace()):
                comment_start = len(trimmed_start[:idx].rstrip())
                scalar = trimmed_start[:comment_start]
                comment = trimmed_start[comment_start:]
                break

        scalar = scalar.rstrip()
        if not scalar:
            repaired_lines.append(line)
            continue
        first_char = scalar[0]
        if first_char in ("|", ">"):
            block_scalar_indent = indent
            repaired_lines.append(line)
            continue
        if first_char in ("'", '"'):
            repaired_lines.append(line)
            continue

        has_colon_separator = any(
            scalar[i] == ":" and i + 1 < len(scalar) and scalar[i + 1].isspace()
            for i in range(len(scalar))
        )
        invalid_flow_like_scalar = False
        if first_char in ("[", "{", "@", "`"):
            try:
                yaml.safe_load(scalar)
            except yaml.YAMLError:
                invalid_flow_like_scalar = True

        if not has_colon_separator and not invalid_flow_like_scalar:
            repaired_lines.append(line)
            continue

        quoted_scalar = "'" + scalar.replace("'", "''") + "'"
        repaired_lines.append(f"{key}:{leading_whitespace}{quoted_scalar}{comment}")
        changed = True

    return "\n".join(repaired_lines) if changed else None


def parse_skill_frontmatter(content: str, fallback_name: str) -> dict[str, Any]:
    match = re.match(
        r"\A\ufeff?---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)",
        content,
        re.DOTALL,
    )
    if match is None:
        raise ValueError("SKILL.md requires YAML frontmatter")
    raw_frontmatter = match.group(1)
    try:
        metadata = parse_skill_yaml(raw_frontmatter)
    except yaml.YAMLError as original_exc:
        repaired = _repair_frontmatter_scalar_fields(raw_frontmatter)
        if repaired is None:
            raise ValueError(f"Invalid SKILL.md YAML frontmatter: {original_exc}") from original_exc
        try:
            metadata = parse_skill_yaml(repaired)
        except yaml.YAMLError:
            raise ValueError(f"Invalid SKILL.md YAML frontmatter: {original_exc}") from original_exc
    if not isinstance(metadata, dict):
        raise ValueError("SKILL.md frontmatter must be an object")
    raw_name = metadata.get("name")
    metadata["name"] = raw_name.strip() if isinstance(raw_name, str) and raw_name.strip() else fallback_name
    description = metadata.get("description")
    if not isinstance(description, str) or not description.strip():
        raise ValueError("SKILL.md requires a description")
    metadata["description"] = description.strip()
    title = metadata.get("title")
    metadata["title"] = title.strip() if isinstance(title, str) and title.strip() else metadata["name"]
    return metadata
