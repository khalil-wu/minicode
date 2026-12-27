"""Source local-environment documents, owned by MiniCode's project state."""
from __future__ import annotations

import hashlib
import json
import re
import subprocess
import sys
import tomllib
from datetime import date, datetime, time
from pathlib import Path
from typing import Any, Callable, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from backend.atomic_io import atomic_write_text, canonical_file_path_key, file_mutation_locks
from backend import config as _backend_config
from backend.services.workspace_api_service import run_ui_git_metadata

# Compatibility seams for tests that monkeypatch module-level paths.
# Leave unset (None) so production and config-isolated callers always resolve
# backend.config.DATA_ROOT dynamically instead of freezing at import time.
DATA_ROOT: Path | None = None
SELECTIONS_FILE: Path | None = None
SHELL_ENVIRONMENTS_FILE: Path | None = None


def _data_root() -> Path:
    if DATA_ROOT is not None:
        return Path(DATA_ROOT)
    return Path(_backend_config.DATA_ROOT)


def _selections_file() -> Path:
    if SELECTIONS_FILE is not None:
        return Path(SELECTIONS_FILE)
    return _data_root() / "local-environment-selections.json"


def _shell_environments_file() -> Path:
    if SHELL_ENVIRONMENTS_FILE is not None:
        return Path(SHELL_ENVIRONMENTS_FILE)
    return _data_root() / "local-environment-shell.json"


Platform = Literal["darwin", "linux", "win32"]


class PlatformScript(BaseModel):
    model_config = ConfigDict(extra="allow")
    script: str = ""


class LifecycleScript(PlatformScript):
    darwin: PlatformScript | None = None
    linux: PlatformScript | None = None
    win32: PlatformScript | None = None

    def for_platform(self, platform: str) -> str:
        override = getattr(self, platform)
        return override.script if override is not None and override.script else self.script


class LocalAction(BaseModel):
    model_config = ConfigDict(extra="allow")
    name: str
    command: str
    icon: Literal["tool", "run", "debug", "test"] | None = None
    platform: Platform | None = None

    @field_validator("icon", mode="before")
    @classmethod
    def source_icon(cls, value):
        # Source's icon schema is nullable().catch(null); unknown icons use
        # the same standard Tool presentation as an omitted icon.
        return value if value in ("tool", "run", "debug", "test") else None


class LocalEnvironment(BaseModel):
    model_config = ConfigDict(extra="allow")
    version: int = Field(default=1, ge=1)
    name: str
    setup: LifecycleScript
    cleanup: LifecycleScript = Field(default_factory=LifecycleScript)
    actions: list[LocalAction] = Field(default_factory=list)


MINICODE_ENV_REL = Path(".minicode") / "environments"
CODEX_ENV_REL = Path(".codex") / "environments"
MAX_ENV_DISCOVERY_DEPTH = 50


def environment_directory(root: Path) -> Path:
    return root / MINICODE_ENV_REL


def source_checkout_root(root: Path, *, git_metadata: Callable[..., Any] | None = None) -> Path:
    for path in (root, *root.parents):
        if (path / ".git").exists():
            return path if _is_valid_git_root(path, git_metadata=git_metadata) else root
    return root


def _is_valid_git_root(cursor: Path, *, git_metadata: Callable[..., Any] | None = None) -> bool:
    if not (cursor / ".git").exists():
        return False
    reader = run_ui_git_metadata if git_metadata is None else git_metadata
    proc = reader(cursor, "rev-parse", "--resolve-git-dir", ".git", timeout=1.5)
    return proc.returncode == 0


def ancestor_search_chain(root: Path, *, max_depth: int = MAX_ENV_DISCOVERY_DEPTH,
                          git_metadata: Callable[..., Any] | None = None) -> list[Path]:
    chain: list[Path] = []
    cursor = root.expanduser().resolve()
    for _ in range(max_depth):
        chain.append(cursor)
        if _is_valid_git_root(cursor, git_metadata=git_metadata):
            break
        parent = cursor.parent
        if parent == cursor:
            break
        cursor = parent
    return chain


def config_path_for(root: Path, value: str = "") -> Path:
    resolved_root = root.resolve()
    minicode_dir = (resolved_root / MINICODE_ENV_REL).resolve()
    codex_dir = (resolved_root / CODEX_ENV_REL).resolve()
    if not minicode_dir.is_relative_to(resolved_root) or not codex_dir.is_relative_to(resolved_root):
        raise ValueError("The local environment directory must stay within its project.")
    path = Path(value).resolve() if value else minicode_dir / "environment.toml"
    if path.parent not in {minicode_dir, codex_dir} or path.suffix != ".toml":
        raise ValueError(
            "Local environment files must be TOML documents in the project's "
            ".minicode/environments or .codex/environments directory."
        )
    return path


def _selections() -> dict:
    selections_file = _selections_file()
    if not selections_file.exists():
        return {"workspaces": {}, "worktrees": {}}
    return json.loads(selections_file.read_text(encoding="utf-8"))


def selected_config(root: Path, worktree: Path | None = None, *,
                    git_metadata: Callable[..., Any] | None = None,
                    discovered: list[dict[str, Any]] | None = None) -> Path | None:
    with file_mutation_locks([_selections_file()]):
        selections = _selections()
    if worktree is not None:
        selected = selections["worktrees"].get(canonical_file_path_key(worktree))
        if selected is not None:
            return config_path_for(Path(selected["source_root"]), selected["config_path"]) if selected["config_path"] else None
    inherited = selections["worktrees"].get(canonical_file_path_key(root))
    if inherited is not None:
        return config_path_for(Path(inherited["source_root"]), inherited["config_path"]) if inherited["config_path"] else None
    selected = selections["workspaces"].get(canonical_file_path_key(root))
    if selected is not None:
        return config_path_for(root, selected) if selected else None
    for entry in discovered if discovered is not None else discover_environments(root, git_metadata=git_metadata):
        if entry["type"] == "success" and entry["file_name"] == "environment.toml":
            return Path(entry["config_path"])
    return None


def select_environment(root: Path, config_path: str, worktree: Path | None = None, *, source_workspace_root: Path | None = None) -> None:
    selected = str(config_path_for(root, config_path)) if config_path else ""
    if selected:
        read_environment(root, selected)
    selections_file = _selections_file()
    with file_mutation_locks([selections_file]):
        selections = _selections()
        if worktree is None:
            selections["workspaces"][canonical_file_path_key(root)] = selected
        else:
            selections["worktrees"][canonical_file_path_key(worktree)] = {"source_root": str(root), "config_path": selected,
                "source_workspace_root": str(source_workspace_root or root)}
        selections_file.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(selections_file, json.dumps(selections, ensure_ascii=False, indent=2))


def resolve_environment_config_by_name(
    root: Path,
    environment_name: str,
    *,
    git_metadata: Callable[..., Any] | None = None,
) -> Path | None:
    """Resolve a discovered local environment TOML path by display name, filename, or path."""
    target = str(environment_name or "").strip()
    if not target:
        return None
    discovered = discover_environments(root, git_metadata=git_metadata)
    valid = [entry for entry in discovered if entry.get("type") == "success"]
    target_folded = target.casefold()
    # 1. Exact config path match
    for entry in valid:
        config_path = str(entry.get("config_path") or "")
        if config_path and config_path == target:
            return Path(config_path)
    # 2. Exact display name match (case-sensitive, then case-insensitive)
    for entry in valid:
        env_doc = entry.get("environment") or {}
        name = str(env_doc.get("name") or "").strip()
        if name and name == target:
            return Path(entry["config_path"])
    for entry in valid:
        env_doc = entry.get("environment") or {}
        name = str(env_doc.get("name") or "").strip()
        if name and name.casefold() == target_folded:
            return Path(entry["config_path"])
    # 3. File name or stem match (e.g. "environment.toml" or "environment")
    for entry in valid:
        file_name = str(entry.get("file_name") or "").strip()
        if file_name and (file_name.casefold() == target_folded or Path(file_name).stem.casefold() == target_folded):
            return Path(entry["config_path"])
    return None


def bind_worktree_environment(
    root: Path,
    worktree: Path,
    *,
    git_metadata: Callable[..., Any] | None = None,
    environment_name: str | None = None,
) -> None:
    selected: Path | None = None
    cleaned_name = str(environment_name or "").strip()
    if cleaned_name:
        selected = resolve_environment_config_by_name(root, cleaned_name, git_metadata=git_metadata)
    if selected is None:
        selected = selected_config(root, git_metadata=git_metadata)
    if selected is None:
        select_environment(root, "", worktree)
        return
    checkout = source_checkout_root(root, git_metadata=git_metadata)
    if selected.is_relative_to(checkout):
        target = worktree / selected.relative_to(checkout)
    else:
        target = worktree / MINICODE_ENV_REL / selected.name
    target_root = target.parents[2]
    config_path_for(target_root, str(target))
    if target.exists():
        if not target.is_file() or target.is_symlink():
            raise ValueError("The selected worktree environment is not a regular file.")
    else:
        target.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(target, selected.read_text(encoding="utf-8"))
    select_environment(target_root, str(target), worktree, source_workspace_root=root)


def worktree_source_workspace(root: Path, worktree: Path) -> Path:
    with file_mutation_locks([_selections_file()]):
        entry = _selections()["worktrees"].get(canonical_file_path_key(worktree))
    return Path(entry["source_workspace_root"]) if entry is not None else root


def release_worktree_environment(worktree: Path) -> None:
    selections_file = _selections_file()
    with file_mutation_locks([selections_file]):
        selections = _selections()
        if selections["worktrees"].pop(canonical_file_path_key(worktree), None) is not None:
            atomic_write_text(selections_file, json.dumps(selections, ensure_ascii=False, indent=2))


def read_environment(root: Path, config_path: str = "", *, allow_invalid: bool = False) -> dict:
    path = config_path_for(root, config_path)
    exists = path.exists()
    raw = path.read_bytes() if exists else b""
    revision = hashlib.sha256(raw).hexdigest()
    if not exists:
        return {"config_path": str(path), "revision": revision, "environment": None}
    try:
        environment = LocalEnvironment.model_validate(tomllib.loads(raw.decode("utf-8")))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError, ValidationError) as exc:
        if not allow_invalid:
            raise
        return {
            "config_path": str(path),
            "revision": revision,
            "environment": None,
            "error": {
                "code": "invalid_environment_toml",
                "message": str(exc),
            },
        }
    return {
        "config_path": str(path),
        "revision": revision,
        "environment": environment.model_dump(exclude_none=True),
    }


def _toml_value(value) -> str:
    if isinstance(value, str): return json.dumps(value, ensure_ascii=False)
    if isinstance(value, bool): return "true" if value else "false"
    if isinstance(value, (date, datetime, time)): return value.isoformat()
    if isinstance(value, list): return "[" + ", ".join(_toml_value(item) for item in value) + "]"
    if isinstance(value, dict): return "{ " + ", ".join(f"{json.dumps(key)} = {_toml_value(item)}" for key, item in value.items()) + " }"
    return str(value)


def environment_toml(environment: LocalEnvironment) -> str:
    document = environment.model_dump(exclude_none=True)
    lines = ["# THIS IS AUTOGENERATED BY MINICODE", *[f"{json.dumps(key)} = {_toml_value(value)}"
        for key, value in document.items() if key not in {"setup", "cleanup", "actions"}]]
    for kind in ("setup", "cleanup"):
        lifecycle = document[kind]
        lines.extend(["", f"[{kind}]", *[f"{json.dumps(key)} = {_toml_value(value)}"
            for key, value in lifecycle.items() if key not in {"darwin", "linux", "win32"}]])
        for platform in ("darwin", "linux", "win32"):
            if platform in lifecycle:
                lines.extend(["", f"[{kind}.{platform}]", *[f"{json.dumps(key)} = {_toml_value(value)}" for key, value in lifecycle[platform].items()]])
    for action in document["actions"]:
        lines.extend(["", "[[actions]]", *[f"{json.dumps(key)} = {_toml_value(value)}" for key, value in action.items()]])
    return "\n".join(lines) + "\n"


class EnvironmentConflict(ValueError):
    pass


def save_environment(root: Path, config_path: str, revision: str, environment: LocalEnvironment) -> dict:
    environment.name = environment.name.strip()
    if not environment.name: raise ValueError("Environment name is required.")
    environment.actions = [action for action in environment.actions if action.name.strip() or action.command.strip()]
    for action in environment.actions:
        action.name, action.command = action.name.strip(), action.command.strip()
        if not action.name or not action.command: raise ValueError("Every action needs both a name and a script.")
    path = config_path_for(root, config_path)
    with file_mutation_locks([path]):
        current_raw = path.read_bytes() if path.exists() else b""
        current_revision = hashlib.sha256(current_raw).hexdigest()
        if current_revision != revision:
            raise EnvironmentConflict("The environment file changed since it was opened. Your draft has been kept.")
        # Unknown TOML fields travel through the editable document, just as the
        # original configuration does; saving never rewrites a different file.
        path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(path, environment_toml(environment))
        return read_environment(root, str(path))


def discover_environments(root: Path, *, max_depth: int = MAX_ENV_DISCOVERY_DEPTH,
                          git_metadata: Callable[..., Any] | None = None) -> list[dict[str, Any]]:
    resolved_root = root.expanduser().resolve()
    chain = ancestor_search_chain(resolved_root, max_depth=max_depth, git_metadata=git_metadata)
    git_root = chain[-1] if chain and _is_valid_git_root(chain[-1], git_metadata=git_metadata) else resolved_root
    if resolved_root.is_relative_to(git_root):
        rel = resolved_root.relative_to(git_root).as_posix()
        cwd_rel = "" if rel == "." else rel
    else:
        cwd_rel = ""

    entries: list[dict[str, Any]] = []
    seen_paths: set[Path] = set()
    for distance, cursor in enumerate(chain):
        for dir_kind, env_dir in (
            ("minicode", cursor / MINICODE_ENV_REL),
            ("codex", cursor / CODEX_ENV_REL),
        ):
            if not env_dir.is_dir():
                continue
            for candidate in sorted(env_dir.glob("*.toml"), key=lambda item: item.name.casefold()):
                resolved_file = candidate.resolve()
                if not resolved_file.is_file() or resolved_file in seen_paths:
                    continue
                seen_paths.add(resolved_file)
                raw = b""
                try:
                    raw = resolved_file.read_bytes()
                    revision = hashlib.sha256(raw).hexdigest()
                    environment = LocalEnvironment.model_validate(tomllib.loads(raw.decode("utf-8")))
                except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError, ValidationError, ValueError) as exc:
                    entries.append({
                        "type": "error",
                        "config_path": str(resolved_file),
                        "file_name": resolved_file.name,
                        "source_root": str(cursor),
                        "source_folder_name": cursor.name or str(cursor),
                        "distance": distance,
                        "inherited": distance > 0,
                        "config_dir_kind": dir_kind,
                        "revision": hashlib.sha256(raw).hexdigest(),
                        "environment": None,
                        "error": {
                            "code": "invalid_environment_toml",
                            "message": str(exc),
                        },
                        "cwd_relative_to_git_root": cwd_rel,
                    })
                else:
                    entries.append({
                        "type": "success",
                        "config_path": str(resolved_file),
                        "file_name": resolved_file.name,
                        "source_root": str(cursor),
                        "source_folder_name": cursor.name or str(cursor),
                        "distance": distance,
                        "inherited": distance > 0,
                        "config_dir_kind": dir_kind,
                        "revision": revision,
                        "environment": environment.model_dump(exclude_none=True),
                        "cwd_relative_to_git_root": cwd_rel,
                    })
    entries.sort(
        key=lambda item: (
            item["file_name"] != "environment.toml",
            item["distance"],
            0 if item["config_dir_kind"] == "minicode" else 1,
            item["config_path"].casefold(),
        )
    )
    return entries


def project_environments(root: Path) -> dict:
    all_configs = discover_environments(root)
    local_entries = [entry for entry in all_configs if not entry["inherited"]]
    inherited_entries = [entry for entry in all_configs if entry["inherited"]]
    configs = [entry for entry in local_entries if entry["type"] == "success"]
    selected = selected_config(root, discovered=all_configs)
    return {
        "workspace_root": str(root),
        "configs": configs,
        "project_environments": local_entries,
        "inherited_environments": inherited_entries,
        "all_configs": all_configs,
        "selected_config_path": str(selected) if selected else "",
        "default_config_path": str(config_path_for(root)),
        "platform": sys.platform,
    }


def parse_git_owner_repo(origin_url: str) -> dict[str, str] | None:
    """Parse owner and repository name from SCP SSH or scheme Git remote URLs."""

    url = str(origin_url or "").strip()
    if not url:
        return None
    path = ""
    scheme_match = re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^@/?#]+@)?[^/?#]+/(.+)$", url)
    if scheme_match is not None:
        path = scheme_match.group(1)
    else:
        scp_match = re.match(r"^[^@/\s]+@[^:\s]+:(.+)$", url)
        if scp_match is not None:
            path = scp_match.group(1)
    if not path:
        return None
    path = re.split(r"[?#]", path, maxsplit=1)[0].rstrip("/")
    if path.endswith(".git"):
        path = path[:-4]
    parts = [part for part in path.split("/") if part]
    if len(parts) < 2:
        return None
    return {"owner": parts[-2], "repo_name": parts[-1]}


def project_git_repositories(root: Path) -> list[dict[str, Any]]:
    """Return read-only Git repository root and remote owner metadata for a workspace."""

    resolved_root = root.expanduser().resolve()
    if not resolved_root.is_dir():
        return []
    try:
        top = run_ui_git_metadata(resolved_root, "rev-parse", "--show-toplevel", timeout=1.5)
    except (OSError, subprocess.SubprocessError):
        return []
    if top.returncode != 0 or not top.stdout.strip():
        return []
    repo_root = Path(top.stdout.strip()).resolve()
    origin_url = ""
    try:
        origin = run_ui_git_metadata(repo_root, "config", "--get", "remote.origin.url", timeout=1.5)
        if origin.returncode == 0 and origin.stdout.strip():
            origin_url = origin.stdout.strip()
        else:
            remotes = run_ui_git_metadata(
                repo_root,
                "config",
                "--get-regexp",
                r"^remote\..*\.url$",
                timeout=1.5,
            )
            if remotes.returncode == 0 and remotes.stdout.strip():
                first_line = remotes.stdout.strip().splitlines()[0]
                parts = first_line.split(None, 1)
                if len(parts) == 2:
                    origin_url = parts[1].strip()
    except (OSError, subprocess.SubprocessError):
        origin_url = ""
    return [
        {
            "root": str(repo_root),
            "origin_url": origin_url,
            "owner_repo": parse_git_owner_repo(origin_url),
        }
    ]


def effective_environment(root: Path, worktree: Path | None = None, *, platform: str | None = None,
                          git_metadata: Callable[..., Any] | None = None) -> dict:
    selected = selected_config(root, worktree, git_metadata=git_metadata)
    if selected is None:
        return {"config_path": "", "environment": None, "actions": []}
    document = read_environment(selected.parents[2], str(selected))
    environment = document["environment"]
    return {**document, "actions": [{**action, "index": index} for index, action in enumerate(environment["actions"])
        if action.get("platform") in (None, platform or sys.platform)]} if environment is not None else {**document, "actions": []}


def workspace_environment(path: Path) -> dict:
    from backend.services.workspace_service import main_worktree_root
    path = path.resolve()
    checkout = source_checkout_root(path)
    main = main_worktree_root(path)
    root = main / path.relative_to(checkout)
    worktree = checkout if checkout != main else None
    return {**effective_environment(root, worktree), "source_root": str(root),
            "worktree_path": str(worktree) if worktree is not None else ""}


class LocalEnvironmentActionRequest(BaseModel):
    config_path: str
    revision: str
    index: int = Field(ge=0)


def environment_action(path: Path, request: LocalEnvironmentActionRequest) -> str:
    selected = workspace_environment(path)
    if selected["config_path"] != request.config_path or selected.get("revision") != request.revision:
        raise EnvironmentConflict("The selected local environment changed. Open the action again to use its current script.")
    action = next((action for action in selected["actions"] if action["index"] == request.index), None)
    if action is None: raise ValueError("The local environment action is not available on this platform.")
    return action["command"]


def _normalize_shell_environment_delta(values: Any) -> dict[str, Any] | None:
    if not isinstance(values, dict):
        return None
    raw_set = values.get("set")
    raw_exclude = values.get("exclude")
    if raw_set is not None and not isinstance(raw_set, dict):
        return None
    if raw_exclude is not None and not isinstance(raw_exclude, list):
        return None
    normalized_set = {
        str(k): str(v)
        for k, v in (raw_set or {}).items()
        if isinstance(k, str) and k and isinstance(v, str) and "\n" not in v and "\r" not in v and "\0" not in k and "\0" not in v
    }
    normalized_exclude = list(dict.fromkeys(
        str(item) for item in (raw_exclude or []) if isinstance(item, str) and item and "\0" not in item
    ))
    return {"set": normalized_set, "exclude": normalized_exclude}


def store_worktree_shell_environment(worktree: Path, values: dict) -> None:
    normalized = _normalize_shell_environment_delta(values) or {"set": {}, "exclude": []}
    shell_file = _shell_environments_file()
    with file_mutation_locks([shell_file]):
        saved = json.loads(shell_file.read_text(encoding="utf-8")) if shell_file.exists() else {}
        if not isinstance(saved, dict):
            saved = {}
        saved[canonical_file_path_key(worktree)] = normalized
        shell_file.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(shell_file, json.dumps(saved, ensure_ascii=False, indent=2))


def read_worktree_shell_environment(cwd: Path) -> dict[str, Any] | None:
    shell_file = _shell_environments_file()
    if not shell_file.exists():
        return None
    with file_mutation_locks([shell_file]):
        try:
            saved = json.loads(shell_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
    if not isinstance(saved, dict):
        return None
    resolved = cwd.resolve()
    for path in (resolved, *resolved.parents):
        delta = _normalize_shell_environment_delta(saved.get(canonical_file_path_key(path)))
        if delta is not None:
            return delta
    return None


def worktree_shell_policy(policy, cwd: Path):
    from dataclasses import replace
    delta = read_worktree_shell_environment(cwd)
    if delta is None:
        return policy
    # Explicit configured values and per-command overrides retain their
    # usual precedence over exports from a successful setup script.
    return replace(policy, set_values={**delta["set"], **policy.set_values},
        exclude=tuple(dict.fromkeys((*policy.exclude, *delta["exclude"]))))
