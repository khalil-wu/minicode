from __future__ import annotations

import asyncio
import re
import time
from dataclasses import dataclass, field
from functools import cached_property
from typing import Any, Awaitable, Callable, Iterable

from backend.hooks.runners import HookExecutionError, HookExecutionResult
from backend.hooks.models import unknown_context_metadata

from backend.hooks.policy import event_policy
from backend.hooks.value_utils import parse_json_object


_EXACT_MATCHER_RE = re.compile(r"^[A-Za-z0-9_|]+$")

def _is_exact_matcher(raw: str) -> bool:
    """Return whether ``raw`` uses MiniCode's exact-name matcher grammar.

    ASCII letters, digits, underscore and pipe form exact-match syntax. A
    hyphen, dot, colon, parentheses, ``+`` or
    any other regex metacharacter switches the matcher to regular-expression
    mode.  This distinction prevents a matcher such as ``Bash`` from
    accidentally matching ``BashOutput``.
    """

    return bool(_EXACT_MATCHER_RE.fullmatch(raw))


def compile_hook_matcher(pattern: str | None) -> re.Pattern[str]:
    """Compile a MiniCode hook matcher.

    Empty and ``*`` are match-all patterns.  Exact names and pipe-separated
    names are compiled as anchored alternatives.  All other patterns are
    treated as regular expressions and validated eagerly so discovery can
    reject malformed entries before a turn starts.
    """

    raw = str(pattern or "").strip()
    if not raw or raw == "*":
        return re.compile(r"^.*$", re.DOTALL)
    if _is_exact_matcher(raw):
        alternatives = [
            re.escape(candidate.strip())
            for candidate in raw.split("|")
        ]
        return re.compile(r"^(?:" + "|".join(alternatives) + r")$")
    return re.compile(raw)


def matcher_matches(
    pattern: str | None,
    target: str,
    *,
    tool_match: bool = False,
) -> bool:
    """Evaluate one matcher against a query.

    ``tool_match`` remains an explicit call-site marker for diagnostics, but
    does not rewrite names. Invalid regular expressions fail closed.
    """

    raw = str(pattern or "").strip()
    query = str(target or "")
    if not raw or raw == "*":
        return True

    if _is_exact_matcher(raw):
        for candidate in raw.split("|"):
            if candidate.strip() == query:
                return True
        return False

    try:
        regex = re.compile(raw)
    except re.error:
        return False
    return regex.search(query) is not None


@dataclass(frozen=True)
class HookExecution:
    entry: Any
    stdout: str
    stderr: str
    exit_code: int
    configured_order: int
    completion_order: int
    duration_ms: int
    execution_failed: bool = False
    semantic_stdout: str | None = None
    permission_grant_allowed: bool = True
    context_metadata: dict[str, Any] = field(default_factory=unknown_context_metadata)

    @cached_property
    def json_output(self) -> dict[str, Any] | None:
        return parse_json_object(
            self.semantic_stdout if self.semantic_stdout is not None else self.stdout
        )


def select_handlers(
    entries: Iterable[Any],
    *,
    event: Any,
    match_target: str,
    condition_matches: Callable[[Any], bool],
    match_aliases: tuple[str, ...] = (),
) -> list[Any]:
    policy = event_policy(event)
    selected: list[Any] = []
    tool_match = str(getattr(event, "value", event) or "") in {
        "pre_tool_use",
        "post_tool_use",
        "post_tool_use_failure",
        "permission_request",
        "permission_denied",
    }
    # Match Codex hooks/src/engine/matcher.rs:32-40: when matcher_applies is True
    # and match_target is empty/missing, only catch-all matchers ("" or "*") match;
    # specific Exact/Regex matchers strictly return False instead of bypassing filter.
    should_filter = policy.matcher_applies
    for entry in entries:
        if should_filter and not any(matcher_matches(
            entry.raw_matcher
            if hasattr(entry, "raw_matcher")
            else entry.matcher.pattern,
            target,
            tool_match=tool_match,
        ) for target in (match_target, *(match_aliases if tool_match else ()))):
            continue
        if not condition_matches(entry):
            continue
        selected.append(entry)
    return selected


async def execute_handlers(
    entries: Iterable[Any],
    execute: Callable[[Any], Awaitable[HookExecutionResult]],
    *,
    permission_grant_allowed: Callable[[Any], bool] = lambda entry: True,
) -> list[HookExecution]:
    """Run one matched batch concurrently, then restore config order."""

    async def run_one(
        configured_order: int,
        entry: Any,
    ) -> tuple[int, Any, HookExecutionResult, int, bool]:
        started = time.monotonic()
        execution_failed = False
        try:
            result = await execute(entry)
        except asyncio.CancelledError:
            raise
        except HookExecutionError as exc:
            result = HookExecutionResult("", f"Hook execution failed: {exc}", 1)
            execution_failed = True
        except Exception as exc:
            result = HookExecutionResult("", f"Hook execution failed: {exc}", 1)
        duration_ms = max(0, int((time.monotonic() - started) * 1000))
        return configured_order, entry, result, duration_ms, execution_failed

    tasks = [
        asyncio.create_task(run_one(configured_order, entry))
        for configured_order, entry in enumerate(entries)
    ]
    if not tasks:
        return []
    completed: list[HookExecution] = []
    completion_order = 0
    try:
        for future in asyncio.as_completed(tasks):
            (
                configured_order,
                entry,
                result,
                duration_ms,
                execution_failed,
            ) = await future
            completed.append(
                HookExecution(
                    entry=entry,
                    stdout=result.stdout,
                    stderr=result.stderr,
                    exit_code=result.exit_code,
                    configured_order=configured_order,
                    completion_order=completion_order,
                    duration_ms=duration_ms,
                    execution_failed=execution_failed,
                    semantic_stdout=result.semantic_stdout,
                    permission_grant_allowed=permission_grant_allowed(entry),
                    context_metadata=result.context_metadata,
                )
            )
            completion_order += 1
    except asyncio.CancelledError:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        raise
    completed.sort(key=lambda item: item.configured_order)
    return completed
