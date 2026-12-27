from __future__ import annotations

import logging
import os
import stat
from collections.abc import Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from threading import Lock
from typing import Any

from backend.agent.markdown_scopes import get_minicode_config_home_dir
from backend.agent.user_instructions import _RUST_WHITESPACE, read_global_instruction_text
from backend.managed_settings import default_minicode_managed_dir
from backend.workspace.path_filters import (
    is_local_filename as _is_local_instruction_filename,
)

logger = logging.getLogger(__name__)

# codex-rs/core/src/agents_md.rs and codex-home/src/instructions/mod.rs.
SHARED_INSTRUCTIONS_FILENAME = "AGENTS.md"
SHARED_INSTRUCTIONS_OVERRIDE_FILENAME = "AGENTS.override.md"
INSTRUCTIONS_MAX_BYTES = 32 * 1024
PROJECT_DOC_BUDGET_GUIDANCE = (
    "Trim your project instructions to fit the budget. "
    "If you need to keep them all, increase `project_doc_max_bytes`."
)
AGENTS_MD_SEPARATOR = "\n\n--- project-doc ---\n\n"


@dataclass(frozen=True)
class GuidelineBlock:
    path: Path
    scope: str
    source_kind: str
    label: str
    priority: int
    content: str

    def to_markdown(self) -> str:
        return self.content

    def to_dict(self) -> dict[str, object]:
        return {
            "path": str(self.path), "scope": self.scope,
            "source_kind": self.source_kind, "label": self.label,
            "priority": self.priority, "content": self.content,
        }


def format_environment_labeled_instructions(
    entries: Sequence[tuple[str, str | Path, str]],
    *,
    user_instructions: str = "",
    thread_instructions: str = "",
) -> str:
    """Format instructions with per-environment root labels.

    Matches ``LoadedAgentsMd::environment_labeled_text`` in
    ``codex-rs/core/src/agents_md.rs:413-463``. Single-environment bundles
    keep ``GuidelineBundle.rendered_markdown`` (``legacy_text``), while
    multi-environment callers (e.g. ``environment_prompt.load_environment_project_instructions``)
    emit ``for `{environment_id}` with root {cwd}\\n\\n{contents}`` once per
    consecutive ``(environment_id, cwd)`` group.
    """
    output_parts: list[str] = []
    for instruction in (user_instructions, thread_instructions):
        if instruction:
            output_parts.append(instruction)
    previous_environment: tuple[str, str] | None = None
    for environment_id, cwd, contents in entries:
        cwd_str = str(cwd)
        environment = (environment_id, cwd_str)
        if environment != previous_environment:
            output_parts.append(f"for `{environment_id}` with root {cwd_str}\n\n{contents}")
            previous_environment = environment
        else:
            output_parts.append(contents)
    return "\n\n".join(output_parts)


@dataclass(frozen=True)
class GuidelineBundle:
    workspace_dir: Path | None
    additional_directories: tuple[Path, ...]
    blocks: tuple[GuidelineBlock, ...]
    rendered_markdown: str
    cache_signature: tuple[tuple[str, int, int], ...]
    warnings: tuple[str, ...] = ()

    def environment_labeled_text(
        self,
        *,
        environment_id: str = "local",
        cwd: str | Path | None = None,
    ) -> str:
        """Render this bundle using upstream's environment-labeled layout."""
        user_parts = [block.content for block in self.blocks if block.source_kind == "user_instruction"]
        project_blocks = [block for block in self.blocks if block.source_kind != "user_instruction"]
        root = cwd if cwd is not None else (self.workspace_dir if self.workspace_dir is not None else "")
        return format_environment_labeled_instructions(
            [(environment_id, root, block.content) for block in project_blocks],
            user_instructions="\n\n".join(user_parts),
        )

    def to_dict(self) -> dict[str, object]:
        return {
            "workspace_dir": str(self.workspace_dir) if self.workspace_dir is not None else "",
            "additional_directories": [str(path) for path in self.additional_directories],
            "rendered_markdown": self.rendered_markdown,
            "blocks": [block.to_dict() for block in self.blocks],
        }


_GUIDELINE_CACHE: dict[tuple[object, ...], GuidelineBundle] = {}
_GUIDELINE_CACHE_LOCK = Lock()
_DISCOVERED_INSTRUCTION_PATHS: set[str] = set()
# The home provider retains its last successful value across failed refreshes.
_USER_INSTRUCTIONS_STATE: dict[str, tuple[GuidelineBlock | None, frozenset[str]]] = {}


def clear_guideline_cache() -> None:
    with _GUIDELINE_CACHE_LOCK:
        _GUIDELINE_CACHE.clear()
        _DISCOVERED_INSTRUCTION_PATHS.clear()


def guideline_change_metadata(path: str | Path) -> dict[str, str] | None:
    """Recognize native instruction names and explicitly discovered fallbacks."""
    try:
        resolved = Path(path).expanduser().resolve()
    except OSError:
        resolved = Path(path).expanduser().absolute()
    key = os.path.normcase(str(resolved))
    direct = os.path.normcase(resolved.name) in {
        os.path.normcase(SHARED_INSTRUCTIONS_FILENAME),
        os.path.normcase(SHARED_INSTRUCTIONS_OVERRIDE_FILENAME),
    }
    with _GUIDELINE_CACHE_LOCK:
        discovered = key in _DISCOVERED_INSTRUCTION_PATHS
    if not direct and not discovered:
        return None
    return {"path": str(resolved), "source_kind": "direct"}


def _normalize_directory(value: str | Path | None) -> Path:
    if value is None:
        return Path.cwd().absolute()
    return Path(value).expanduser().absolute()


def _normalize_additional_directories(
    workspace_dir: Path | None,
    additional_directories: list[str | Path] | tuple[str | Path, ...] | None = None,
) -> tuple[Path, ...]:
    normalized: list[Path] = []
    seen: set[str] = set()
    workspace_key = ""
    if workspace_dir is not None:
        try:
            workspace_canonical = workspace_dir.resolve()
        except OSError:
            workspace_canonical = workspace_dir
        workspace_key = os.path.normcase(str(workspace_canonical))
    for raw_path in additional_directories or ():
        path = Path(raw_path).expanduser().absolute()
        try:
            canonical = path.resolve()
        except OSError:
            canonical = path
        key = os.path.normcase(str(canonical))
        if key in seen or key == workspace_key:
            continue
        seen.add(key)
        normalized.append(path)
    return tuple(normalized)


def _get_managed_minicode_dir() -> Path:
    """Shared location for managed skills and agents; not an instruction source."""
    return default_minicode_managed_dir()


def _normalize_project_root_markers(
    project_root_markers: list[str] | tuple[str, ...] | None,
) -> tuple[str, ...]:
    if project_root_markers is None:
        return (".git",)
    return tuple(
        marker
        for marker in project_root_markers
        if isinstance(marker, str) and marker
        and _is_local_instruction_filename(marker)
    )


def _normalize_project_doc_fallback_filenames(
    filenames: list[str] | tuple[str, ...] | None,
) -> tuple[str, ...]:
    normalized: list[str] = []
    for raw_name in filenames or ():
        if not isinstance(raw_name, str):
            continue
        name = raw_name
        if (
            not name
            or name in {SHARED_INSTRUCTIONS_FILENAME, SHARED_INSTRUCTIONS_OVERRIDE_FILENAME}
            or name in normalized
        ):
            continue
        if not _is_local_instruction_filename(name):
            logger.warning("Ignoring project instruction fallback that is not a filename")
            continue
        normalized.append(name)
    return tuple(normalized)


def _normalize_project_doc_max_bytes(value: int | None) -> int:
    if value is None:
        return INSTRUCTIONS_MAX_BYTES
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return INSTRUCTIONS_MAX_BYTES


def _find_project_root(
    start: Path,
    project_root_markers: list[str] | tuple[str, ...] | None = None,
) -> Path | None:
    """Return the git/project root at or above ``start``, or None if none found.

    Walks up looking for configured project-root markers. MiniCode defaults to
    ``.git``; an explicitly empty list disables parent traversal.
    """
    try:
        current = start.expanduser().absolute()
    except OSError:
        return None
    markers = _normalize_project_root_markers(project_root_markers)
    if not markers:
        return None
    for directory in (current, *current.parents):
        for marker in markers:
            try:
                if (directory / marker).exists():
                    return directory
            except OSError:
                # codex-rs/core/src/agents_md.rs:219-227 uses FindUpErrorPolicy::Ignore
                # so unreadable ancestor markers never hide readable cwd instructions.
                continue
    return None


def _instruction_scope_chain(
    scope_dir: Path,
    project_root_markers: list[str] | tuple[str, ...] | None = None,
) -> list[Path]:
    """Directories from project root down to ``scope_dir`` (inclusive), root first.

    When ``scope_dir`` is not inside a project, only ``scope_dir`` is returned.
    """
    markers = _normalize_project_root_markers(project_root_markers)
    if not markers:
        return [scope_dir]
    root = _find_project_root(scope_dir, markers)
    if root is None:
        return [scope_dir]
    try:
        scope_resolved = scope_dir.expanduser().absolute()
        root_resolved = root.expanduser().absolute()
    except OSError:
        return [scope_dir]
    # Build root -> scope_dir inclusive. parents are cwd-first, so reverse.
    chain: list[Path] = [scope_resolved]
    for parent in scope_resolved.parents:
        chain.append(parent)
        if parent == root_resolved:
            break
    else:
        # scope_dir was not under root (shouldn't happen) — fall back to cwd only.
        return [scope_dir]
    chain.reverse()  # root first, scope_dir last
    return chain


def _instruction_candidates(
    scope_dir: Path,
    *,
    project_root_markers: tuple[str, ...],
    project_doc_fallback_filenames: tuple[str, ...],
) -> list[tuple[Path, str, str, int]]:
    candidates: list[tuple[Path, str, str, int]] = []
    names = (
        SHARED_INSTRUCTIONS_OVERRIDE_FILENAME,
        SHARED_INSTRUCTIONS_FILENAME,
        *project_doc_fallback_filenames,
    )
    for depth, directory in enumerate(_instruction_scope_chain(scope_dir, project_root_markers)):
        for name in names:
            path = directory / name
            try:
                metadata = path.stat()
            except FileNotFoundError:
                continue
            # Non-ENOENT metadata errors bubble up to match
            # codex-rs/core/src/agents_md.rs:254-262 (sandboxed callers fail closed).
            if stat.S_ISREG(metadata.st_mode):
                candidates.append((path, "project_instruction", "Project Instructions", 40 + depth))
                break
    return candidates


def _iter_guideline_specs(
    workspace_dir: Path | None,
    additional_directories: tuple[Path, ...],
    *,
    project_root_markers: tuple[str, ...],
    project_doc_fallback_filenames: tuple[str, ...],
) -> list[tuple[Path, str, str, int, str]]:
    specs: list[tuple[Path, str, str, int, str]] = []
    seen_paths: set[str] = set()
    for scope in ((workspace_dir,) if workspace_dir is not None else ()) + additional_directories:
        for path, kind, label, priority in _instruction_candidates(
            scope,
            project_root_markers=project_root_markers,
            project_doc_fallback_filenames=project_doc_fallback_filenames,
        ):
            try:
                resolved = path.resolve()
            except OSError:
                resolved = path.absolute()
            key = os.path.normcase(str(resolved))
            if key not in seen_paths:
                seen_paths.add(key)
                specs.append((path, kind, label, priority, str(path.parent)))
                with _GUIDELINE_CACHE_LOCK:
                    _DISCOVERED_INSTRUCTION_PATHS.add(key)
    return specs


def _load_user_instructions(warnings_out: list[str]) -> GuidelineBlock | None:
    """Native home provider: override, then AGENTS, with last-good retention."""
    user_dir = get_minicode_config_home_dir()
    key = os.path.normcase(str(user_dir.absolute()))
    loaded = None
    warnings: list[str] = []
    for name in (SHARED_INSTRUCTIONS_OVERRIDE_FILENAME, SHARED_INSTRUCTIONS_FILENAME):
        path = user_dir / name
        try:
            if not stat.S_ISREG(path.stat().st_mode):
                continue
            content = read_global_instruction_text(path)
        except FileNotFoundError:
            continue
        except OSError as exc:
            warnings.append(f"Failed to read global AGENTS.md instructions from `{path}`: {exc}")
            continue
        if content:
            loaded = GuidelineBlock(path, str(user_dir), "user_instruction", "User Instructions", 10, content)
            break
    with _GUIDELINE_CACHE_LOCK:
        previous, active_warnings = _USER_INSTRUCTIONS_STATE.get(key, (None, frozenset()))
        if loaded is None and warnings:
            loaded = previous
        _USER_INSTRUCTIONS_STATE[key] = (loaded, frozenset(warnings))
    for warning in warnings:
        if warning not in active_warnings:
            logger.warning(warning)
            warnings_out.append(warning)
    return loaded


def _build_signature(
    specs: list[tuple[Path, str, str, int, str]],
) -> tuple[tuple[str, int, int], ...]:
    signature: list[tuple[str, int, int]] = []
    for path, _, _, _, _ in specs:
        try:
            stat = path.stat()
        except FileNotFoundError:
            continue
        signature.append((str(path), stat.st_mtime_ns, stat.st_size))
    return tuple(signature)


def _read_blocks(
    specs: list[tuple[Path, str, str, int, str]],
    *,
    project_doc_max_bytes: int = INSTRUCTIONS_MAX_BYTES,
    warnings_out: list[str] | None = None,
) -> tuple[GuidelineBlock, ...]:
    blocks: list[GuidelineBlock] = []
    remaining = project_doc_max_bytes
    for path, kind, label, priority, scope in specs:
        if remaining == 0:
            if project_doc_max_bytes > 0 and warnings_out is not None:
                warnings_out.append(
                    f"Skipped project instructions starting at `{path}` because the "
                    f"{project_doc_max_bytes}-byte budget was exhausted. {PROJECT_DOC_BUDGET_GUIDANCE}"
                )
            break
        try:
            data = path.read_bytes()
        except FileNotFoundError:
            continue
        # Non-ENOENT read errors bubble up to match
        # codex-rs/core/src/agents_md.rs:152-156 (sandboxed callers fail closed).
        if len(data) > remaining:
            if warnings_out is not None:
                warnings_out.append(
                    f"Loaded only {remaining} of {len(data)} bytes from `{path}` "
                    f"under the {project_doc_max_bytes}-byte project instruction budget. {PROJECT_DOC_BUDGET_GUIDANCE}"
                )
            data = data[:remaining]
        content = data.decode("utf-8", errors="replace")
        # codex-rs/core/src/agents_md.rs:171 uses Rust str::trim semantics.
        if content.strip(_RUST_WHITESPACE):
            blocks.append(GuidelineBlock(path, scope, kind, label, priority, content))
            remaining -= len(data)
    return tuple(blocks)


def load_project_guideline_bundle(
    workspace_dir: str | Path | None = None,
    additional_directories: list[str | Path] | tuple[str | Path, ...] | None = None,
    *,
    load_reason: str = "session_start",
    project_root_markers: list[str] | tuple[str, ...] | None = None,
    project_doc_fallback_filenames: list[str] | tuple[str, ...] | None = None,
    project_doc_max_bytes: int | None = None,
    include_user_instructions: bool = True,
    hook_manager: Any | None = None,
) -> GuidelineBundle:
    # These compatibility parameters do not create an instruction hook or import graph.
    _ = load_reason, hook_manager
    workspace_path = _normalize_directory(workspace_dir) if workspace_dir is not None else None
    extra_paths = _normalize_additional_directories(workspace_path, additional_directories)
    root_markers = _normalize_project_root_markers(project_root_markers)
    fallback_filenames = _normalize_project_doc_fallback_filenames(project_doc_fallback_filenames)
    max_bytes = _normalize_project_doc_max_bytes(project_doc_max_bytes)
    warnings: list[str] = []
    user = _load_user_instructions(warnings) if include_user_instructions else None
    specs = _iter_guideline_specs(
        workspace_path, extra_paths,
        project_root_markers=root_markers,
        project_doc_fallback_filenames=fallback_filenames,
    ) if max_bytes > 0 else []
    signature = _build_signature(specs)
    cache_key = (
        str(workspace_path), tuple(map(str, extra_paths)), root_markers,
        fallback_filenames, max_bytes, bool(include_user_instructions), user,
    )
    with _GUIDELINE_CACHE_LOCK:
        cached = _GUIDELINE_CACHE.get(cache_key)
    if cached is not None and cached.cache_signature == signature and not warnings:
        return cached
    project_warnings: list[str] = []
    project_blocks = _read_blocks(specs, project_doc_max_bytes=max_bytes, warnings_out=project_warnings)
    blocks = ((user,) if user is not None else ()) + project_blocks
    rendered = user.content if user is not None else ""
    project_text = "\n\n".join(block.content for block in project_blocks)
    if project_text:
        rendered += (AGENTS_MD_SEPARATOR if rendered else "") + project_text
    bundle = GuidelineBundle(
        workspace_path, extra_paths, blocks, rendered, signature,
        tuple(warnings + project_warnings),
    )
    with _GUIDELINE_CACHE_LOCK:
        # The global provider reports a continuing failure once; cached project
        # budget diagnostics belong to the captured repository snapshot.
        _GUIDELINE_CACHE[cache_key] = replace(bundle, warnings=tuple(project_warnings))
    return bundle


def load_project_guidelines(
    workspace_dir: str | Path | None = None,
    additional_directories: list[str | Path] | tuple[str | Path, ...] | None = None,
    *,
    load_reason: str = "session_start",
    project_root_markers: list[str] | tuple[str, ...] | None = None,
    project_doc_fallback_filenames: list[str] | tuple[str, ...] | None = None,
    project_doc_max_bytes: int | None = None,
    hook_manager: Any | None = None,
) -> str:
    return load_project_guideline_bundle(
        workspace_dir, additional_directories,
        load_reason=load_reason, project_root_markers=project_root_markers,
        project_doc_fallback_filenames=project_doc_fallback_filenames,
        project_doc_max_bytes=project_doc_max_bytes, hook_manager=hook_manager,
    ).rendered_markdown


def load_matching_project_rules(
    workspace_dir: str | Path | None,
    target_paths: list[str | Path] | tuple[str | Path, ...],
    additional_directories: list[str | Path] | tuple[str | Path, ...] | None = None,
    *,
    project_root_markers: list[str] | tuple[str, ...] | None = None,
    project_doc_fallback_filenames: list[str] | tuple[str, ...] | None = None,
    hook_manager: Any | None = None,
) -> str:
    """Compatibility entry point; native AGENTS discovery has no conditional rules."""
    return ""
