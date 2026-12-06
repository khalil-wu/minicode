from __future__ import annotations

import json
import os
import stat
import tomllib
from pathlib import Path

from backend.config import DATA_ROOT, STATE_ROOT
from backend.atomic_io import atomic_write_text, file_mutation_locks


TRUSTED_WORKSPACES_FILE = Path(DATA_ROOT) / "trusted_workspaces.json"


def _user_config_toml_path(state_root: Path | None = None) -> Path:
    if state_root is not None:
        base = Path(state_root).expanduser()
    else:
        import backend.config as _config_mod

        base = Path(_config_mod.STATE_ROOT)
    return base / "config.toml"


def project_trust_level_from_user_config(
    workspace_root: Path,
    *,
    state_root: Path | None = None,
) -> str | None:
    """Read `[projects.<path>].trust_level` from user `config.toml`."""
    config_path = _user_config_toml_path(state_root)
    if not config_path.is_file():
        return None
    try:
        parsed = tomllib.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError):
        return None
    if not isinstance(parsed, dict):
        return None
    from backend.config_layers import resolve_project_trust_from_config

    return resolve_project_trust_from_config(parsed, workspace_root)


def _upsert_project_trust_in_toml(text: str, project_key: str, trust_level: str) -> str:
    quoted_key = json.dumps(project_key, ensure_ascii=False)
    header = f"[projects.{quoted_key}]"
    lines = text.splitlines()
    out: list[str] = []
    in_section = False
    replaced = False
    found_section = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            if in_section and not replaced:
                out.append(f'trust_level = "{trust_level}"')
                replaced = True
            in_section = stripped == header
            if in_section:
                found_section = True
            out.append(line)
            continue
        if in_section and stripped.startswith("trust_level") and "=" in stripped:
            out.append(f'trust_level = "{trust_level}"')
            replaced = True
            continue
        out.append(line)
    if in_section and not replaced:
        out.append(f'trust_level = "{trust_level}"')
    elif not found_section:
        if out and out[-1].strip():
            out.append("")
        out.append(header)
        out.append(f'trust_level = "{trust_level}"')
    return "\n".join(out) + "\n"


def set_project_trust_level(
    workspace_root: Path,
    trust_level: str,
    *,
    state_root: Path | None = None,
) -> None:
    """Persist `[projects.<path>].trust_level` in user `config.toml` and sync the trust ledger."""
    level = str(trust_level or "").strip().lower()
    if level not in {"trusted", "untrusted"}:
        raise ValueError(f"Unsupported project trust_level: {trust_level!r}")
    directory = Path(workspace_root).expanduser().resolve()
    normalized_directory = os.path.normcase(str(directory))
    config_path = _user_config_toml_path(state_root)
    ledger_path = (
        Path(state_root).expanduser() / "trusted_workspaces.json"
        if state_root is not None
        else TRUSTED_WORKSPACES_FILE
    )
    with file_mutation_locks([config_path, ledger_path]):
        existing_toml = config_path.read_text(encoding="utf-8") if config_path.is_file() else ""
        updated_toml = _upsert_project_trust_in_toml(existing_toml, str(directory), level)
        config_path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(config_path, updated_toml)
        payload = json.loads(ledger_path.read_text(encoding="utf-8")) if ledger_path.exists() else []
        roots = payload if isinstance(payload, list) else payload.get("roots", [])
        if not isinstance(roots, list):
            roots = []
        filtered = [
            root
            for root in roots
            if not (
                isinstance(root, str)
                and os.path.normcase(str(Path(root).expanduser().resolve())) == normalized_directory
            )
        ]
        if level == "trusted":
            filtered.append(str(directory))
        if isinstance(payload, dict):
            payload["roots"] = filtered
            out_payload = payload
        else:
            out_payload = filtered
        ledger_path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(ledger_path, json.dumps(out_payload, ensure_ascii=False, indent=2))


def trust_created_task_directory(task_directory: Path) -> None:
    """Register the actual directory minted by a projectless create operation."""
    directory = task_directory.resolve()
    normalized_directory = os.path.normcase(str(directory))
    with file_mutation_locks([TRUSTED_WORKSPACES_FILE]):
        payload = json.loads(TRUSTED_WORKSPACES_FILE.read_text(encoding="utf-8")) if TRUSTED_WORKSPACES_FILE.exists() else []
        roots = payload if isinstance(payload, list) else payload["roots"]
        # Even when a parent default-task directory is trusted in the ledger, record
        # the exact task directory so desktop cold restarts can restore it directly
        # without widening authorization across siblings.
        if any(
            os.path.normcase(str(Path(root).expanduser().resolve())) == normalized_directory
            for root in roots
        ):
            return
        roots.append(str(directory))
        TRUSTED_WORKSPACES_FILE.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(TRUSTED_WORKSPACES_FILE, json.dumps(payload, ensure_ascii=False, indent=2))


def untrust_created_task_directory(task_directory: Path) -> None:
    """Roll back a freshly minted workspace trust entry on creation failure."""
    directory = task_directory.expanduser().resolve()
    normalized_directory = os.path.normcase(str(directory))
    with file_mutation_locks([TRUSTED_WORKSPACES_FILE]):
        if not TRUSTED_WORKSPACES_FILE.exists():
            return
        try:
            payload = json.loads(TRUSTED_WORKSPACES_FILE.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return
        roots = payload if isinstance(payload, list) else payload.get("roots") if isinstance(payload, dict) else None
        if not isinstance(roots, list):
            return
        filtered = [
            root
            for root in roots
            if not (
                isinstance(root, str)
                and os.path.normcase(str(Path(root).expanduser().resolve())) == normalized_directory
            )
        ]
        if len(filtered) == len(roots):
            return
        if isinstance(payload, dict):
            payload["roots"] = filtered
            out_payload = payload
        else:
            out_payload = filtered
        atomic_write_text(TRUSTED_WORKSPACES_FILE, json.dumps(out_payload, ensure_ascii=False, indent=2))


def _trusted_workspace_values() -> list[str]:
    try:
        payload = json.loads(TRUSTED_WORKSPACES_FILE.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return []
    values = (
        payload
        if isinstance(payload, list)
        else payload.get("roots", [])
        if isinstance(payload, dict)
        else []
    )
    if not isinstance(values, list):
        return []
    return [value for value in values if isinstance(value, str) and value.strip()]


def _resolved_trusted_roots(values):
    seen: set[str] = set()
    for value in values:
        try:
            candidate = Path(value).expanduser().resolve()
        except OSError:
            continue
        if not candidate.is_dir():
            continue
        key = os.path.normcase(str(candidate))
        if key in seen:
            continue
        seen.add(key)
        yield candidate


def trusted_workspace_roots() -> tuple[Path, ...]:
    """Read the desktop main process' authoritative workspace-trust ledger."""
    return tuple(_resolved_trusted_roots(_trusted_workspace_values()))


def _worktree_trust_root(directory: Path) -> Path | None:
    """Source git-utils trust: prove gitdir, commondir and checkout backlinks."""
    def metadata_text(path: Path) -> str:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > 64 * 1024:
            raise ValueError("Git metadata must be a bounded regular file")
        data = path.read_bytes()
        if len(data) > 64 * 1024:
            raise ValueError("Git metadata exceeds the Source size boundary")
        return os.fsdecode(data.strip())

    def gitdir(path: Path) -> Path:
        value = metadata_text(path)
        target = value[7:].strip(" \t\r\n\v\f")
        if not value.startswith("gitdir:") or not target:
            raise ValueError("Missing Git directory pointer")
        return Path(os.path.abspath(path.parent / target))

    try:
        checkout = directory
        while not os.path.lexists(checkout / ".git"):
            if checkout.parent == checkout:
                return None
            checkout = checkout.parent
        dot_git = checkout / ".git"
        if not dot_git.is_file():
            return None
        linked = gitdir(dot_git)
        info = linked.lstat()
        if not stat.S_ISDIR(info.st_mode) or os.name == "nt" and info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            return None
        linked = linked.resolve(strict=True)
        if linked.parent.name != "worktrees":
            return None
        common = linked.parent.parent
        backlink = linked / metadata_text(linked / "gitdir")
        linked_common = linked / metadata_text(linked / "commondir")
        if (backlink.name != ".git" or str(backlink.parent.resolve(strict=True)) != str(checkout)
                or str(linked_common.resolve(strict=True)) != str(common)):
            return None
        primary = common.parent
        primary_git = primary / ".git"
        actual = primary_git.resolve(strict=True) if primary_git.is_dir() else gitdir(primary_git).resolve(strict=True)
        return primary if str(actual) == str(common) else None
    except (OSError, UnicodeError, ValueError):
        return None


def is_workspace_trusted(workspace_root: Path | None) -> bool:
    """Chosen roots and validated linked checkouts share the current trust ledger."""

    if workspace_root is None:
        return False
    try:
        resolved = Path(workspace_root).expanduser().resolve()
    except OSError:
        return False
    if not resolved.is_dir():
        return False
    declared = project_trust_level_from_user_config(resolved)
    if declared == "untrusted":
        return False
    if declared == "trusted":
        return True
    # Native picker/task creation stores canonical roots. Check lexical
    # ancestors first, then resolve their actual current targets before trust.
    # Alias entries still participate; no authorization survives a ledger edit
    # or a directory/junction change through a retained result cache.
    values = _trusted_workspace_values()
    values.sort(key=lambda value: not resolved.is_relative_to(Path(value).expanduser().absolute()))
    trusted_roots = []
    for trusted_root in _resolved_trusted_roots(values):
        trusted_roots.append(trusted_root)
        try:
            resolved.relative_to(trusted_root)
            return True
        except ValueError:
            continue
    primary = _worktree_trust_root(resolved)
    return primary is not None and any(primary.is_relative_to(root) for root in trusted_roots)
