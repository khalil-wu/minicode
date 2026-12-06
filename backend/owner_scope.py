"""Composite conversation/workspace ownership for persisted runtime data."""

from __future__ import annotations

import os
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Mapping


@dataclass(frozen=True, order=True)
class OwnerScope:
    conversation_id: str = ""
    workspace_root: str = ""

    def to_json(self) -> dict[str, str]:
        return {
            "conversation_id": self.conversation_id,
            "workspace_root": self.workspace_root,
        }


_prepared_scope_aliases: ContextVar[tuple[tuple[OwnerScope, OwnerScope], ...]] = ContextVar(
    "prepared_scope_aliases", default=(),
)


@contextmanager
def bind_prepared_projectless_scope(conversation_id: str, execution_cwd: str):
    """Read this thread's legacy uploads during admission without publishing grants."""
    target = make_owner_scope(conversation_id, execution_cwd)
    source = make_owner_scope(conversation_id, "")
    token = _prepared_scope_aliases.set((*_prepared_scope_aliases.get(), (target, source)))
    try:
        yield
    finally:
        _prepared_scope_aliases.reset(token)


def _canonical_file_uri(uri_text: str) -> str:
    from backend.workspace.executor_paths import ExecutorPath

    path = ExecutorPath.parse(uri_text)
    normalized = path.uri.lower() if path.convention == "windows" else path.uri
    # Preserve drive/root URIs (`file:///`, `file:///c:/`) while stripping redundant trailing slashes.
    if normalized.endswith("/") and len(normalized) > len("file:///"):
        trimmed = normalized.rstrip("/")
        if path.convention == "windows" and len(trimmed) == len("file:///c:"):
            return trimmed + "/"
        return trimmed
    return normalized


def _local_native_from_file_uri(uri_text: str) -> str | None:
    if not uri_text.startswith("file:"):
        return None
    try:
        from backend.workspace.executor_paths import ExecutorPath

        parsed = ExecutorPath.parse(uri_text)
    except Exception:
        return None
    host_convention = "windows" if os.name == "nt" else "posix"
    if parsed.convention != host_convention:
        return None
    try:
        resolved = str(Path(parsed.native).resolve(strict=False))
    except (OSError, RuntimeError, ValueError):
        resolved = parsed.native
    return os.path.normcase(resolved)


def _workspace_roots_equivalent(left: str, right: str) -> bool:
    if left == right:
        return True
    if not left or not right:
        return False
    left_is_uri = left.startswith("file:")
    right_is_uri = right.startswith("file:")
    if left_is_uri and right_is_uri:
        left_native = _local_native_from_file_uri(left)
        right_native = _local_native_from_file_uri(right)
        return left_native is not None and left_native == right_native
    if left_is_uri and not right_is_uri:
        left_native = _local_native_from_file_uri(left)
        return left_native is not None and left_native == right
    if right_is_uri and not left_is_uri:
        right_native = _local_native_from_file_uri(right)
        return right_native is not None and right_native == left
    return False


def canonical_workspace_root(value: str | Path | None) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    if text.startswith("file:"):
        return _canonical_file_uri(text)
    try:
        resolved = str(Path(text).resolve(strict=False))
    except OSError:
        try:
            resolved = os.path.abspath(text)
        except (OSError, RuntimeError, ValueError) as exc:
            raise ValueError("invalid workspace_root") from exc
    except (RuntimeError, ValueError) as exc:
        raise ValueError("invalid workspace_root") from exc
    return os.path.normcase(resolved)


def make_owner_scope(
    conversation_id: str | None,
    workspace_root: str | Path | None,
) -> OwnerScope:
    return OwnerScope(
        conversation_id=str(conversation_id or "").strip(),
        workspace_root=canonical_workspace_root(workspace_root),
    )


def normalize_owner_scopes(
    raw_scopes: Any,
    *,
    conversation_id: str = "",
    conversation_ids: Iterable[str] = (),
    workspace_root: str | Path | None = None,
    strict: bool = False,
) -> tuple[OwnerScope, ...]:
    """Parse v1 composite grants, falling back to the legacy owner fields."""

    scopes: list[OwnerScope] = []
    if strict and not isinstance(raw_scopes, list):
        raise ValueError("owner_scopes must be a list")
    if isinstance(raw_scopes, list):
        for raw in raw_scopes:
            if not isinstance(raw, Mapping):
                if strict:
                    raise ValueError("owner scope entries must be objects")
                continue
            if strict and (
                not isinstance(raw.get("conversation_id", ""), str)
                or not isinstance(raw.get("workspace_root", ""), str)
            ):
                raise ValueError("owner scope fields must be strings")
            scope = make_owner_scope(
                raw.get("conversation_id") or "",
                raw.get("workspace_root"),
            )
            if scope.conversation_id or scope.workspace_root:
                scopes.append(scope)
            elif strict:
                raise ValueError("owner scope entries may not be empty")

    if not scopes and not strict:
        owners = [str(value or "").strip() for value in conversation_ids]
        if not any(owners):
            owners = [str(conversation_id or "").strip()]
        owners = list(dict.fromkeys(owner for owner in owners if owner))
        canonical_workspace = canonical_workspace_root(workspace_root)
        if owners:
            scopes.extend(
                OwnerScope(conversation_id=owner, workspace_root=canonical_workspace)
                for owner in owners
            )
        elif canonical_workspace:
            scopes.append(OwnerScope(workspace_root=canonical_workspace))

    return tuple(dict.fromkeys(scopes))


def owner_scope_matches(
    scopes: Iterable[OwnerScope],
    conversation_id: str | None,
    workspace_root: str | Path | None,
) -> bool:
    """Require one exact composite grant; never cross-product separate owners."""

    try:
        requested = make_owner_scope(conversation_id, workspace_root)
    except (TypeError, ValueError):
        return False
    normalized = tuple(scopes)
    if not normalized:
        # Ownerless legacy records may remain usable by explicitly unscoped
        # maintenance/test callers, but a real conversation/workspace request
        # must never inherit them as public data.
        return not requested.conversation_id and not requested.workspace_root
    for scope in normalized:
        # Match exact composite `(conversation_id, workspace_root)` grants (with
        # local `file://` URI <-> native path equivalence). Legacy workspace-only
        # scopes (`conversation_id == ""`) only satisfy explicit workspace-only
        # lookups (`requested.conversation_id == ""`), never leaking into
        # conversation-scoped requests.
        if not scope.conversation_id:
            if (
                not requested.conversation_id
                and bool(scope.workspace_root)
                and _workspace_roots_equivalent(requested.workspace_root, scope.workspace_root)
            ):
                return True
            continue
        if (
            requested.conversation_id == scope.conversation_id
            and _workspace_roots_equivalent(requested.workspace_root, scope.workspace_root)
        ):
            return True
    for target, source in _prepared_scope_aliases.get():
        if (
            requested.conversation_id == target.conversation_id
            and _workspace_roots_equivalent(requested.workspace_root, target.workspace_root)
            and any(
                scope.conversation_id == source.conversation_id
                and _workspace_roots_equivalent(scope.workspace_root, source.workspace_root)
                for scope in normalized
            )
        ):
            return True
    return False


def grant_owner_scope(
    scopes: Iterable[OwnerScope],
    *,
    source_conversation_id: str,
    target_conversation_id: str,
    target_workspace_root: str | Path | None = None,
) -> tuple[OwnerScope, ...]:
    """Grant a fork or workspace migration the explicitly selected owner root."""

    current = tuple(scopes)
    source = str(source_conversation_id or "").strip()
    target = str(target_conversation_id or "").strip()
    if not source or not target:
        return current
    source_scopes = [scope for scope in current if scope.conversation_id == source]
    if not source_scopes:
        return current
    explicit_workspace = canonical_workspace_root(target_workspace_root)
    additions = [
        OwnerScope(
            conversation_id=target,
            workspace_root=(
                explicit_workspace if target_workspace_root is not None else scope.workspace_root
            ),
        )
        for scope in source_scopes
    ]
    return tuple(dict.fromkeys((*current, *additions)))


def remove_conversation_scopes(
    scopes: Iterable[OwnerScope],
    conversation_id: str,
) -> tuple[OwnerScope, ...]:
    owner = str(conversation_id or "").strip()
    return tuple(scope for scope in scopes if scope.conversation_id != owner)
