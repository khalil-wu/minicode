"""User-owned Git preferences used by the desktop Git actions."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict

from backend.agent.markdown_scopes import get_minicode_config_home_dir
from backend.atomic_io import atomic_write_text, file_mutation_locks


GIT_PREFERENCES_FILE: Path | None = None


def _git_preferences_file() -> Path:
    """Resolve the Git preferences file dynamically at call time.

    ``GIT_PREFERENCES_FILE`` remains as a backwards-compatible monkeypatch
    seam: when set to a non-``None`` path it takes precedence over
    ``get_minicode_config_home_dir()``.
    """
    if GIT_PREFERENCES_FILE is not None:
        return Path(GIT_PREFERENCES_FILE)
    return get_minicode_config_home_dir() / "git-preferences.json"
_SAMPLE_BRANCH_SUFFIX = "thread"
_FORBIDDEN_REF_CHARS = frozenset("~^:?*[\\")


def validate_git_branch_name(branch: str) -> str | None:
    """Validate a full branch name against git check-ref-format --branch rules."""
    if not branch:
        return "Branch name cannot be empty."
    if branch == "@":
        return "Branch name cannot be '@'."
    if branch.startswith("-"):
        return "Branch name cannot start with '-'."
    if branch.startswith("/") or branch.endswith("/"):
        return "Branch name cannot start or end with '/'."
    if branch.endswith("."):
        return "Branch name cannot end with '.'."
    if ".." in branch or "//" in branch or "@{" in branch:
        return "Branch name cannot contain '..', '//', or '@{'."
    for ch in branch:
        code = ord(ch)
        if code <= 0x20 or code == 0x7F or ch in _FORBIDDEN_REF_CHARS:
            return f"Branch name contains invalid character {ch!r}."
    for segment in branch.split("/"):
        if not segment:
            return "Branch name cannot contain empty path segments."
        if segment.startswith("."):
            return "Branch path segments cannot start with '.'."
        if segment.endswith(".lock"):
            return "Branch path segments cannot end with '.lock'."
    return None


def validate_git_branch_prefix(prefix: str) -> str | None:
    """Validate a configured prefix by checking a generated sample branch name."""
    if prefix == "":
        return None
    return validate_git_branch_name(f"{prefix}{_SAMPLE_BRANCH_SUFFIX}")


class GitPreferences(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    branch_prefix: str = "codex/"
    always_force_push: bool = False
    create_draft_pull_requests: bool = True
    pull_request_merge_method: Literal["merge", "squash"] = "merge"
    commit_instructions: str = ""
    pull_request_instructions: str = ""
    review_delivery: Literal["inline", "detached"] = "inline"
    git_based_review: bool = True


def _read_preferences(preferences_file: Path | None = None) -> GitPreferences:
    target = preferences_file if preferences_file is not None else _git_preferences_file()
    try:
        contents = target.read_text(encoding="utf-8")
    except FileNotFoundError:
        return GitPreferences()
    return GitPreferences.model_validate_json(contents)


def get_git_preferences() -> GitPreferences:
    target = _git_preferences_file()
    with file_mutation_locks([target]):
        return _read_preferences(target)


def update_git_preferences(updates: GitPreferences) -> GitPreferences:
    if "branch_prefix" in updates.model_fields_set:
        error = validate_git_branch_prefix(updates.branch_prefix)
        if error:
            raise ValueError(error)
    target = _git_preferences_file()
    with file_mutation_locks([target]):
        preferences = _read_preferences(target).model_copy(update=updates.model_dump(exclude_unset=True))
        atomic_write_text(target, json.dumps(preferences.model_dump(), ensure_ascii=False, indent=2) + "\n")
        return preferences


def generated_branch_name(name: str) -> str:
    return get_git_preferences().branch_prefix + name
