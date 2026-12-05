"""Canonical filesystem roots owned by the MiniCode runtime."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any


def _default_state_root() -> Path:
    configured = str(os.environ.get("MINICODE_STATE_ROOT") or "").strip()
    if configured:
        return Path(configured).expanduser().resolve()
    return (Path.home() / ".minicode").resolve()


def _configured_path_override(config: Any, attr: str) -> Path | None:
    raw = getattr(config, attr, None) if config is not None else None
    if raw is None and isinstance(config, dict):
        raw = config.get(attr)
    if isinstance(raw, Path):
        return raw.expanduser().resolve()
    if isinstance(raw, str) and raw.strip():
        return Path(raw.strip()).expanduser().resolve()
    return None


def agent_runtime_root(base_dir: Path | None = None) -> Path:
    """Return the durable root for agent-owned runtime state.

    ``base_dir`` is an exact test/caller override. ``MINICODE_STATE_ROOT`` is
    the application state root and receives the standard ``data/agent-runtime``
    suffix. Without either override, MiniCode owns state below ``~/.minicode``.
    """

    if base_dir is not None:
        return Path(base_dir).expanduser().resolve()
    return _default_state_root() / "data" / "agent-runtime"


def resolve_sqlite_home(
    config: Any = None,
    *,
    base_dir: Path | None = None,
) -> Path:
    """Resolve the directory storing MiniCode state SQLite databases (`sqlite_home`)."""
    if base_dir is not None:
        return Path(base_dir).expanduser().resolve()
    env_override = str(os.environ.get("MINICODE_SQLITE_HOME") or os.environ.get("CODEX_SQLITE_HOME") or "").strip()
    if env_override:
        return Path(env_override).expanduser().resolve()
    cfg_override = _configured_path_override(config, "sqlite_home")
    if cfg_override is not None:
        return cfg_override
    if config is None:
        try:
            from backend.config import load_config_layer_stack

            effective = load_config_layer_stack(cwd=None).effective_non_project_config()
            cfg_override = _configured_path_override(effective, "sqlite_home")
            if cfg_override is not None:
                return cfg_override
        except Exception:
            pass
    return _default_state_root() / "data"


def resolve_log_dir(
    config: Any = None,
    *,
    base_dir: Path | None = None,
) -> Path:
    """Resolve the server/runtime log output directory (`log_dir`)."""
    if base_dir is not None:
        return Path(base_dir).expanduser().resolve()
    env_override = str(os.environ.get("MINICODE_LOG_DIR") or "").strip()
    if env_override:
        return Path(env_override).expanduser().resolve()
    cfg_override = _configured_path_override(config, "log_dir")
    if cfg_override is not None:
        return cfg_override
    if config is None:
        try:
            from backend.config import load_config_layer_stack

            effective = load_config_layer_stack(cwd=None).effective_non_project_config()
            cfg_override = _configured_path_override(effective, "log_dir")
            if cfg_override is not None:
                return cfg_override
        except Exception:
            pass
    return _default_state_root() / "logs"


def allowed_symlinked_codex_home(
    config_layer_stack: Any,
    codex_home: Path,
) -> Path | None:
    """1:1 port of `codex-rs/config/src/codex_home_symlink.rs::allowed_symlinked_codex_home`.

    Returns the opted-in home ONLY when the non-profile User config layer sets
    `allow_symlinked_codex_home = true` (never consulting project config).
    """
    if config_layer_stack is None:
        return None
    layers = getattr(config_layer_stack, "layers", ()) or ()
    enabled = False
    for layer in layers:
        source = getattr(layer, "source", None)
        if getattr(source, "kind", "") == "user" and not getattr(source, "profile", ""):
            cfg = getattr(layer, "config", None)
            if isinstance(cfg, dict) and isinstance(cfg.get("allow_symlinked_codex_home"), bool):
                enabled = cfg["allow_symlinked_codex_home"]
    if not enabled:
        return None
    canonical_home = Path(codex_home).expanduser().resolve()
    for env_name in ("CODEX_HOME", "MINICODE_HOME"):
        raw_alias = str(os.environ.get(env_name) or "").strip()
        if not raw_alias:
            continue
        alias_path = Path(raw_alias)
        if alias_path.is_absolute():
            try:
                if alias_path.resolve() == canonical_home:
                    return alias_path
            except OSError:
                continue
    return canonical_home
