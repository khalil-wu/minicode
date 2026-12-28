"""Render MiniCode's always-on Skill catalog."""

from __future__ import annotations

import logging
import json
from pathlib import Path

from backend.skills.manager import SkillManager
from backend.skills.loader import SkillMeta

logger = logging.getLogger(__name__)
_SOURCE_MESSAGES = json.loads(Path(__file__).with_name("source-catalog-instructions.json").read_text(encoding="utf-8"))["messages"]


def utf8_prefix(value: str, maximum: int) -> str:
    encoded = value.encode("utf-8")
    end = min(len(encoded), maximum)
    while 0 < end < len(encoded) and encoded[end] & 0xC0 == 0x80:
        end -= 1
    return encoded[:end].decode("utf-8")


def _render_source_host_catalog(metas: list[SkillMeta], *, limit: int, token_budget: bool,
                                include_usage: bool) -> str:
    rank = {"builtin": 0, "managed": 1, "workspace": 2, "user": 3, "plugin": 4}
    metas = sorted(metas, key=lambda meta: (rank.get(meta.source_level, 4), meta.name, str(meta.source_path)))
    paths = [str(meta.source_path).replace("\\", "/") for meta in metas]
    descriptions = [meta.description[:1021] + "..." if len(meta.description) > 1024 else meta.description for meta in metas]
    cost = (lambda value: (len(value.encode("utf-8")) + 3) // 4) if token_budget else len
    roots = list(dict.fromkeys(str(meta.alias_root).replace("\\", "/").rstrip("/") for meta in metas if meta.alias_root is not None))
    aliases = {root: f"r{index}" for index, root in enumerate(roots)}
    root_lines = [f"- `{alias}` = `{root}`" for root, alias in aliases.items()]
    short_paths = []
    for path in paths:
        root = max((root for root in roots if path.startswith(root + "/")), key=len, default=None)
        short_paths.append(aliases[root] + path[len(root):] if root is not None else path)
    plain_intro = _SOURCE_MESSAGES["SKILLS_INTRO_WITH_SOURCE_LOCATORS"]
    alias_intro = _SOURCE_MESSAGES["SKILLS_INTRO_WITH_HOST_ALIASES"]
    plain_suffix = _SOURCE_MESSAGES["SKILLS_HOW_TO_USE_WITH_SOURCE_LOCATORS"]
    alias_suffix = _SOURCE_MESSAGES["SKILLS_HOW_TO_USE_WITH_HOST_ALIASES"]
    def row(index: int, description: str, locators: list[str]) -> str:
        return f"- {metas[index].name}: {description} (file: {locators[index]})" if description else f"- {metas[index].name}: (file: {locators[index]})"
    alias_overhead = max(0, cost("### Skill roots\n" + "\n".join(root_lines) + "\n" + alias_intro) - cost(plain_intro))
    plain_cost = sum(cost(row(index, description, paths) + "\n") for index, description in enumerate(descriptions))
    alias_cost = alias_overhead + sum(cost(row(index, description, short_paths) + "\n") for index, description in enumerate(descriptions))
    aliased = bool(roots) and alias_cost < plain_cost
    locators = short_paths if aliased else paths
    available = max(0, limit - (alias_overhead if aliased else 0))
    full_rows = [row(index, description, locators) for index, description in enumerate(descriptions)]
    if sum(cost(line + "\n") for line in full_rows) <= available:
        rendered = full_rows
    else:
        minimum = [row(index, "", locators) for index in range(len(metas))]
        if sum(cost(line + "\n") for line in minimum) <= available:
            allocations = [0] * len(metas)
            used = sum(cost(line + "\n") for line in minimum)
            while used < available:
                changed = False
                for index, description in enumerate(descriptions):
                    count = allocations[index]
                    if count == len(description):
                        continue
                    delta = cost(row(index, description[:count + 1], locators) + "\n") - cost(row(index, description[:count], locators) + "\n")
                    if used + delta <= available:
                        allocations[index] += 1
                        used += delta
                        changed = True
                if not changed:
                    break
            rendered = [row(index, description[:allocations[index]], locators) for index, description in enumerate(descriptions)]
        else:
            rendered = []
            used = 0
            for line in minimum:
                charged = cost(line + "\n")
                if used + charged > available:
                    break
                rendered.append(line)
                used += charged
            logger.warning("Exceeded skills context budget. All skill descriptions were removed and %d additional skills were not included in the model-visible skills list.", len(metas) - len(rendered))
    lines = ["## Skills", alias_intro if aliased else plain_intro]
    if aliased:
        lines.extend(["### Skill roots", *root_lines])
    lines.extend(["### Available skills", *rendered])
    if include_usage:
        lines.extend(["### How to use skills", alias_suffix if aliased else plain_suffix])
    return "\n" + "\n".join(lines) + "\n"


def _render_source_environment_catalog(metas, catalog, *, limit, token_budget, unified_catalog=None,
                                       include_usage=True):
    cost = (lambda value: (len(value.encode("utf-8")) + 3) // 4) if token_budget else len
    rows = [(meta.name, meta.description, "file", str(meta.source_path).replace("\\", "/")) for meta in metas]
    if unified_catalog is not None:
        for entry in unified_catalog.merged.entries:
            if not entry.is_model_visible():
                continue
            kind = "cloud package" if entry.authority.kind == "cloud" else "executor package"
            rows.append((entry.name, entry.description, kind, entry.package))
    elif catalog is not None:
        rows.extend((entry.name, entry.description, "executor package", entry.package)
            for entry in catalog.entries if entry.enabled and entry.allow_implicit_invocation)
    rows.sort(key=lambda row: (row[0], row[2], row[3]))
    host_roots = list(dict.fromkeys(str(meta.alias_root).replace("\\", "/").rstrip("/") for meta in metas if meta.alias_root is not None))
    roots = {f"r{index}": root for index, root in enumerate(host_roots)}
    if unified_catalog is not None:
        roots |= unified_catalog.aliases.all_mappings()
    elif catalog is not None:
        roots |= catalog.aliases
    root_lines = [f"- `{alias}` = `{root}`" for alias, root in roots.items()]
    short_rows = []
    for name, description, kind, locator in rows:
        expected_prefix = "c" if kind == "cloud package" else "e" if kind == "executor package" else "r"
        matches = [
            (len(root), alias, root)
            for alias, root in roots.items()
            if alias.startswith(expected_prefix) and locator.startswith(root.rstrip("/") + "/")
        ]
        if matches:
            _, alias, root = max(matches)
            locator = alias + locator[len(root):]
        short_rows.append((name, description, kind, locator))
    plain_intro = _SOURCE_MESSAGES["SKILLS_INTRO_WITH_SOURCE_LOCATORS"]
    alias_intro = "A skill is a set of instructions provided through a `SKILL.md` source. Below is the list of skills that can be used. Each entry includes a name, description, and source locator. Short locators can be expanded using the skill roots table."
    alias_instruction = "- Root aliases: Pass short package locators directly to `skills.read`; it resolves their matching alias from `### Skill roots`."

    def row(value, description):
        name, _, kind, locator = value
        return f"- {name}: {description} ({kind}: {locator})" if description else f"- {name}: ({kind}: {locator})"

    plain_cost = sum(cost(row(value, value[1]) + "\n") for value in rows)
    alias_overhead = max(0, cost("### Skill roots\n" + "\n".join(root_lines) + "\n" + alias_intro) - cost(plain_intro))
    aliased = bool(roots) and alias_overhead + sum(cost(row(value, value[1]) + "\n") for value in short_rows) < plain_cost
    rows = short_rows if aliased else rows
    available = max(0, limit - (alias_overhead if aliased else 0))
    plain = [row(value, value[1]) for value in rows]
    minimum = [row(value, "") for value in rows]
    if sum(cost(value + "\n") for value in plain) <= available:
        rendered = plain
    elif sum(cost(value + "\n") for value in minimum) <= available:
        allocation = [0] * len(rows)
        used = sum(cost(value + "\n") for value in minimum)
        while used < available:
            changed = False
            for index, value in enumerate(rows):
                count = allocation[index]
                if count == len(value[1]):
                    continue
                delta = cost(row(value, value[1][:count + 1]) + "\n") - cost(row(value, value[1][:count]) + "\n")
                if used + delta <= available:
                    allocation[index] += 1
                    used += delta
                    changed = True
            if not changed:
                break
        rendered = [row(value, value[1][:allocation[index]]) for index, value in enumerate(rows)]
    else:
        rendered, used = [], 0
        for value in minimum:
            size = cost(value + "\n")
            if used + size > available:
                break
            rendered.append(value)
            used += size
    sections = ["## Skills", alias_intro if aliased else plain_intro]
    if aliased:
        sections.extend(["### Skill roots", *root_lines])
    sections.extend(["### Available skills", *rendered])
    if include_usage:
        sections.append("### How to use skills")
        if aliased:
            sections.append(alias_instruction)
        sections.append(_SOURCE_MESSAGES["SKILLS_HOW_TO_USE_WITH_SOURCE_LOCATORS"])
    return "\n" + "\n".join(sections) + "\n"


class SkillExecutor:
    """Keep lightweight Skill discovery separate from turn-scoped injection."""

    def __init__(self, skill_manager: SkillManager) -> None:
        self._manager = skill_manager

    def build_layer1_summary(
        self,
        max_chars: int | None = None,
        *,
        context_window_tokens: int | None = None,
        include_skills_usage_instructions: bool = True,
    ) -> str:
        """Render Source host metadata separately from its full usage policy."""
        metas = [meta for meta in self._manager.list_metas() if meta.allow_implicit_invocation]
        executor_catalog = self._manager.executor_catalog
        unified_catalog = getattr(self._manager, "unified_skill_catalog", None)
        has_unified_visible = unified_catalog is not None and any(
            entry.is_model_visible() for entry in unified_catalog.merged.entries
        )
        if (not metas and executor_catalog is None and not has_unified_visible) or not self._manager.include_instructions:
            return ""
        configured = self._manager.max_context_tokens
        if max_chars is not None:
            limit, token_budget = max(0, int(max_chars)), False
            if limit == 0:
                return ""
        elif configured is not None:
            limit, token_budget = min(configured, 10_000), True
        elif context_window_tokens is not None and context_window_tokens > 0:
            limit, token_budget = max(1, context_window_tokens * 2 // 100), True
        else:
            limit, token_budget = 8_000, False
        if unified_catalog is not None or executor_catalog is not None:
            return _render_source_environment_catalog(
                metas,
                executor_catalog,
                limit=limit,
                token_budget=token_budget,
                unified_catalog=unified_catalog,
                include_usage=include_skills_usage_instructions,
            )
        return _render_source_host_catalog(metas, limit=limit, token_budget=token_budget,
                                           include_usage=include_skills_usage_instructions)


def _whole_entries_with_omission_notice(lines: list[str], *, max_chars: int) -> str:
    if max_chars <= 0 or not lines:
        return ""
    total = len(lines)
    for included_count in range(total, -1, -1):
        omitted = total - included_count
        notice = f"- ... {omitted} skills omitted by context budget" if omitted else ""
        candidate = "\n".join([*lines[:included_count], *([notice] if notice else [])])
        if len(candidate) <= max_chars:
            return candidate
    return ""


def _cap_layer1_summary(summary: str, *, max_chars: int) -> str:
    """Hard-cap a pre-rendered MiniCode catalog at complete entry boundaries."""
    lines = [line for line in summary.splitlines() if line.strip()]
    if not lines or len(summary) <= max_chars:
        return summary
    if max_chars <= 0:
        return ""
    return _whole_entries_with_omission_notice(lines, max_chars=max_chars)
