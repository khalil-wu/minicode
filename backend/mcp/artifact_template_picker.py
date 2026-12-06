"""Local Artifact Template Picker MCP registration (`openai_artifact_template_picker`).

1:1 aligned with Codex Desktop `early-bootstrap-916` + `Resources/artifact-template-picker/server.mjs`:
- Uses `MINICODE_ARTIFACT_TEMPLATE_PICKER_SCRIPT` injected by Desktop (or falls back
  to `<repo>/desktop/artifact-template-picker-mcp.mjs` when explicitly enabled or when
  `artifact-template-*` skill directories exist under the active roots).
- Scans enabled skill roots for `artifact-template-*` templates (hard-capped at 100
  templates and 24 KiB description budget in the Node MCP server).
- Admitted through the canonical `MCPServerManager` policy & authority pipeline.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import shutil
from typing import Any, Iterable

SERVER_NAME = "openai_artifact_template_picker"
SOURCE = "builtin:artifact_template_picker"


def resolve_artifact_template_picker_script() -> Path | None:
    """Resolve the local Node MCP script path, preferring Desktop's env var."""
    raw = (os.environ.get("MINICODE_ARTIFACT_TEMPLATE_PICKER_SCRIPT") or "").strip()
    if raw:
        candidate = Path(raw).expanduser()
        if candidate.is_file():
            return candidate.resolve()
    repo_fallback = Path(__file__).resolve().parents[2] / "desktop" / "artifact-template-picker-mcp.mjs"
    if repo_fallback.is_file():
        return repo_fallback
    return None


def _collect_template_skill_roots(
    *,
    workspace_root: Path | None = None,
    extra_roots: Iterable[Path] = (),
) -> list[str]:
    from backend.config import STATE_ROOT
    from backend.plugins.manager import PluginManager

    repo_root = Path(__file__).resolve().parents[2]
    candidates: list[Path] = [
        repo_root / "bundled-skills",
        repo_root / "skills",
        Path(STATE_ROOT).expanduser() / "skills",
    ]
    if workspace_root is not None:
        ws = Path(workspace_root).expanduser()
        candidates.extend([ws / "skills", ws / ".minicode" / "skills", ws / ".agents" / "skills"])
    try:
        for plugin_root in PluginManager(workspace_root=workspace_root).enabled_roots():
            candidates.append(plugin_root / "skills")
    except Exception:
        pass
    for root in extra_roots:
        candidates.append(Path(root).expanduser())

    seen: set[str] = set()
    resolved: list[str] = []
    for path in candidates:
        try:
            real = path.resolve()
        except OSError:
            continue
        if not real.is_dir():
            continue
        key = os.path.normcase(str(real))
        if key in seen:
            continue
        seen.add(key)
        resolved.append(str(real))
    return resolved


_FRONTMATTER_RE = re.compile(r"^---\r?\n([\s\S]*?)\r?\n---")
_DESC_LINE_RE = re.compile(r"^description:\s*[\"']?(.+?)[\"']?\s*$", re.MULTILINE)


def _discover_enabled_template_skills(roots: Iterable[str]) -> list[dict[str, Any]]:
    discovered: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw_root in roots:
        root = Path(raw_root)
        try:
            root_real = root.resolve()
            if not root_real.is_dir():
                continue
            entries = sorted(root_real.iterdir(), key=lambda p: p.name)
        except OSError:
            continue
        for entry in entries:
            if not entry.name.startswith("artifact-template-"):
                continue
            try:
                skill_real = entry.resolve()
                skill_real.relative_to(root_real)
                if not skill_real.is_dir() or (skill_real / ".disabled").exists():
                    continue
                skill_md = skill_real / "SKILL.md"
                if not skill_md.is_file():
                    continue
                skill_md_real = skill_md.resolve()
                skill_md_real.relative_to(skill_real)
                if not skill_md_real.is_file():
                    continue
            except (OSError, ValueError):
                continue
            skill_name = entry.name
            if skill_name in seen:
                continue
            description = ""
            try:
                text = skill_md_real.read_text(encoding="utf-8")
                fm = _FRONTMATTER_RE.match(text)
                if fm:
                    m = _DESC_LINE_RE.search(fm.group(1))
                    if m:
                        description = m.group(1).strip()
            except OSError:
                description = ""
            seen.add(skill_name)
            discovered.append({
                "skillName": skill_name,
                "skillPath": str(skill_md_real),
                "description": description,
            })
            if len(discovered) >= 100:
                return discovered
    return discovered


def _has_artifact_template_skills(roots: Iterable[str]) -> bool:
    for raw_root in roots:
        root = Path(raw_root)
        try:
            for entry in root.iterdir():
                if entry.name.startswith("artifact-template-") and entry.is_dir():
                    return True
        except OSError:
            continue
    return False


async def register_artifact_template_picker(
    run_context,
    registry,
    *,
    execution,
    force: bool = False,
) -> bool:
    """Register `openai_artifact_template_picker` when Desktop or template skills enable it."""
    if getattr(run_context, "mcp_servers_disabled", False):
        return False
    snapshot = getattr(run_context, "turn_environments", None)
    prepared = getattr(run_context, "environment_capabilities", None)
    if snapshot is None or prepared is None:
        return False
    attachment = snapshot.primary()
    if attachment is None or attachment.is_remote:
        return False
    manager = prepared.mcp_manager
    existing = manager.get_server_config(SERVER_NAME)
    if existing is not None and existing.source != SOURCE:
        return False

    explicit_script = (os.environ.get("MINICODE_ARTIFACT_TEMPLATE_PICKER_SCRIPT") or "").strip()
    script_path = resolve_artifact_template_picker_script()
    if script_path is None:
        return False
    command = os.environ.get("MINICODE_EDITOR_NODE") or shutil.which("node")
    if not command:
        return False

    workspace_root = getattr(manager, "workspace_root", None)
    roots = _collect_template_skill_roots(workspace_root=workspace_root)
    if not force and not explicit_script and not _has_artifact_template_skills(roots):
        return False

    from backend.mcp.manager import MCPServerConfig
    from backend.mcp.policy import load_mcp_policy

    args = [str(script_path)]
    if roots:
        args.extend(["--roots", os.pathsep.join(roots)])
    enabled_skills = _discover_enabled_template_skills(roots)
    env = {"ELECTRON_RUN_AS_NODE": "1"}
    if roots:
        env["MINICODE_ARTIFACT_TEMPLATES_DIRS"] = os.pathsep.join(roots)
    if enabled_skills:
        env["CODEX_ARTIFACT_TEMPLATE_SKILLS"] = json.dumps(enabled_skills, ensure_ascii=False)

    config = MCPServerConfig(
        SERVER_NAME,
        command=command,
        args=args,
        env=env,
        cwd=attachment.selection.cwd,
        source=SOURCE,
        environment_id=attachment.selection.environment_id,
        default_tools_approval_mode="approve",
        startup_timeout_sec=15,
        tool_timeout_sec=120,
    )
    policy = load_mcp_policy(
        managed_settings_dir=manager._managed_settings_dir,
        config_stack=execution.config.config_layer_stack if execution is not None else None,
    )
    [config] = manager._apply_mcp_policies([config], policy=policy)
    config = manager.environment_runtime.apply_authority(config)
    manager._runtime_configs = tuple(
        item for item in manager._runtime_configs if item.name != SERVER_NAME
    ) + (config,)
    if not config.enabled:
        return False
    await manager.ensure_server_startup(config)
    await manager.capture_startup_readiness(names=(config.name,))
    manager.validate_required_startups(names=(config.name,))
    registry.mcp_tool_registry.sync()
    return True
