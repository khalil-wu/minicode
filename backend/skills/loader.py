"""MiniCode progressive-disclosure Skill loader.

SKILL.md owns the agent-visible name, description, and instructions.
Product metadata and MCP dependencies come from agents/openai.yaml.
"""

from __future__ import annotations

import logging
import os
import re
import stat
import yaml
from concurrent.futures import Future
from copy import deepcopy
from dataclasses import dataclass, field
from collections import deque
from pathlib import Path
from threading import Lock, local
from typing import Any

from backend.agent.instruction_discovery import _get_managed_minicode_dir
from backend.agent.markdown_scopes import get_minicode_config_home_dir
from backend.config import PROJECT_ROOT, STATE_ROOT
from backend.feature_flags import load_feature_flags
from backend.skills.frontmatter import parse_skill_frontmatter
from backend.skills.config import SkillsConfiguration, skills_configuration_from_stack

logger = logging.getLogger(__name__)


@dataclass
class SkillMeta:
    """Skill 元数据（Layer 1）。"""
    name: str
    description: str
    display_name: str = ""
    short_description: str = ""
    icon: str = ""
    icon_large: str = ""
    brand_color: str = ""
    mcp_dependencies: list[str] = field(default_factory=list)
    allow_implicit_invocation: bool = True
    user_invocable: bool = True
    default_prompt: str = ""
    source_path: Path = field(default_factory=lambda: Path("."))
    canonical_path: Path | None = None
    logical_source_path: Path | None = None
    source_level: str = "builtin"  # managed / plugin / user / workspace / builtin
    mcp_dependency_specs: list[dict[str, Any]] = field(default_factory=list)
    products: tuple[str, ...] = ()
    original_name: str = ""
    alias_root: Path | None = None
    agent_plugin: bool = False
    plugin_enabled: bool = True
    plugin_id: str | None = None

    def to_layer1_summary(self) -> str:
        """Render MiniCode's absolute-path catalog line."""
        title = f"{self.name} ({self.display_name})" if self.display_name else self.name
        policy = "" if self.allow_implicit_invocation else " [explicit only]"
        path = str(self.source_path).replace("\\", "/")
        return f"- {title}: {self.description}{policy} (file: {path})"


@dataclass
class SkillFull:
    """完整 Skill 数据（Layer 1 + Layer 2）。"""
    meta: SkillMeta
    content: str  # Layer 2: SKILL.md 正文（去掉 frontmatter）
    raw_content: str = ""  # 完整 SKILL.md；显式调用时原样注入

    @property
    def token_estimate(self) -> int:
        """估算 Layer 2 内容的 token 数。"""
        return len(self.content) // 4


_PARSE_ERROR_STATE = local()


def _parse_frontmatter_collecting_errors(
    loader: SkillLoader,
    path: Path,
    level: str,
    errors: list[dict[str, str]],
) -> SkillMeta | None:
    prev = getattr(_PARSE_ERROR_STATE, "sink", None)
    _PARSE_ERROR_STATE.sink = errors
    try:
        return loader._parse_frontmatter(path, level)
    finally:
        _PARSE_ERROR_STATE.sink = prev


class SkillDiscoveryCache:
    """Share physical root reads only within one settings inventory request."""

    def __init__(self) -> None:
        self._roots: dict[tuple[str, Path, bool], Future[tuple[list[SkillMeta], list[dict[str, str]]]]] = {}
        self._lock = Lock()

    def read_with_errors(
        self,
        loader: SkillLoader,
        level: str,
        root: Path,
        direct_children: bool,
    ) -> tuple[list[SkillMeta], list[dict[str, str]]]:
        key = (level, root, direct_children)
        with self._lock:
            future = self._roots.get(key)
            owner = future is None
            if owner:
                future = self._roots[key] = Future()
        if owner:
            try:
                errors: list[dict[str, str]] = []
                metas = [
                    meta
                    for path in loader.skill_files_for_root(root, direct_children=direct_children)
                    if (meta := _parse_frontmatter_collecting_errors(loader, path, level, errors)) is not None
                ]
                future.set_result((metas, errors))
            except BaseException as error:
                future.set_exception(error)
        # Each project applies its own enablement, plugin and role policy.
        metas, errors = future.result()
        return deepcopy(metas), deepcopy(errors)

    def read(self, loader: SkillLoader, level: str, root: Path, direct_children: bool) -> list[SkillMeta]:
        metas, _errors = self.read_with_errors(loader, level, root, direct_children)
        return metas


class SkillLoader:
    """
    SKILL.md 发现与解析。

    使用示例：
        loader = SkillLoader()
        all_skills = loader.discover()                # Layer 1
        full = loader.load_full("frontend-dev")       # Layer 2
    """

    def __init__(self, project_root: Path | str | None = None) -> None:
        self._project_root = self._normalize_project_root(project_root)
        self._discovered = False
        self._catalog: list[SkillMeta] = []
        self._settings_catalog: list[tuple[SkillMeta, bool]] = []
        self._path_cache: dict[str, SkillMeta] = {}
        self._logical_path_cache: dict[str, SkillMeta] = {}
        self._full_cache: dict[str, SkillFull] = {}
        self._role_disabled_paths: set[str] = set()
        self._role_disabled_names: set[str] = set()
        self._role_bundled_enabled = True
        self._role_plugins_enabled = True
        self._skills_configuration = SkillsConfiguration()
        self._direct_skill_roots: set[str] = set()
        self._disabled_plugin_roots: set[str] = set()
        self._plugin_roots_by_skills_dir: dict[str, Path] = {}
        self._plugin_ids_by_skills_dir: dict[str, str] = {}
        self._config_stack = None
        self._plugin_snapshot = None
        self._discovery_config_fingerprint: str | None = None
        self._discovery_config_stack = None
        self._extra_roots: tuple[Path, ...] = ()
        self._discovery_errors: list[dict[str, str]] = []

    def for_workspace_refresh(self) -> SkillLoader:
        """Keep the caller's restrictions, without retaining the old inventory."""
        loader = SkillLoader()
        loader._project_root = self._project_root
        loader._extra_roots = self._extra_roots
        loader._role_disabled_paths = self._role_disabled_paths.copy()
        loader._role_disabled_names = self._role_disabled_names.copy()
        loader._role_bundled_enabled = self._role_bundled_enabled
        loader._role_plugins_enabled = self._role_plugins_enabled
        return loader

    def set_extra_roots(self, roots: tuple[Path, ...]) -> None:
        self._extra_roots = roots
        self._discovered = False
        self._catalog.clear()
        self._settings_catalog.clear()
        self._path_cache.clear()
        self._logical_path_cache.clear()
        self._full_cache.clear()
        self._discovery_errors.clear()

    @property
    def discovery_errors(self) -> list[dict[str, str]]:
        return [dict(item) for item in self._discovery_errors]

    @property
    def skills_configuration(self) -> SkillsConfiguration:
        return self._skills_configuration

    def restrict_role(self, config: dict[str, Any], features: dict[str, bool]) -> bool:
        """Layer Codex role restrictions onto this child-owned loader."""
        previous = (len(self._role_disabled_paths), len(self._role_disabled_names),
            self._role_bundled_enabled, self._role_plugins_enabled)
        for entry in config.get("config", []):
            if entry["enabled"] is not False:
                continue
            path, name = entry.get("path"), entry.get("name")
            if path is not None and name is None:
                self._role_disabled_paths.add(self._path_key(Path(path)))
            elif path is None and name is not None and name.strip():
                self._role_disabled_names.add(name.strip())
            else:
                logger.warning("Ignoring skills.config entry without exactly one non-empty path or name selector")
        self._role_bundled_enabled = self._role_bundled_enabled and config.get("bundled", {}).get("enabled", True)
        self._role_plugins_enabled = self._role_plugins_enabled and features.get("plugins", True)
        return previous != (len(self._role_disabled_paths), len(self._role_disabled_names),
            self._role_bundled_enabled, self._role_plugins_enabled)

    def _role_allows(self, meta: SkillMeta, *, source_path_key: str | None = None) -> bool:
        if self._role_disabled_paths and (
            (source_path_key if source_path_key is not None else self._path_key(meta.source_path)) in self._role_disabled_paths
            or self._path_key(meta.source_path.parent) in self._role_disabled_paths
        ):
            return False
        return not (
            meta.name in self._role_disabled_names
            or (meta.source_level == "builtin" and not self._role_bundled_enabled)
            or (meta.source_level == "plugin" and not self._role_plugins_enabled)
        )

    def restrict_discovered_catalog(self) -> None:
        """Project receiving-role restrictions onto an admitted host snapshot."""
        self._catalog = [meta for meta in self._catalog if self._role_allows(meta)]
        self._settings_catalog = [(meta, enabled) for meta, enabled in self._settings_catalog
            if self._role_allows(meta)]
        self._path_cache = {self._path_key(meta.canonical_path or meta.source_path): meta for meta in self._catalog}
        self._logical_path_cache = {}
        allowed_full_keys: set[str] = set()
        for meta in self._catalog:
            canonical = meta.canonical_path or meta.source_path
            canonical_key = self._path_key(canonical)
            self._logical_path_cache[canonical_key] = meta
            self._logical_path_cache[self._logical_path_key(canonical)] = meta
            self._logical_path_cache[self._logical_path_key(meta.source_path)] = meta
            if meta.logical_source_path is not None:
                self._logical_path_cache[self._logical_path_key(meta.logical_source_path)] = meta
            allowed_full_keys.add(self._logical_path_key(canonical))
            allowed_full_keys.add(canonical_key)
        self._full_cache = {key: full for key, full in self._full_cache.items()
            if key in allowed_full_keys}

    def set_project_root(self, project_root: Path | str | None) -> None:
        """Rebind discovery to the active session workspace."""
        normalized = self._normalize_project_root(project_root)
        if normalized == self._project_root:
            return
        self._project_root = normalized
        self._discovered = False
        self._catalog.clear()
        self._settings_catalog.clear()
        self._path_cache.clear()
        self._logical_path_cache.clear()
        self._full_cache.clear()

    @staticmethod
    def _normalize_project_root(project_root: Path | str | None) -> Path | None:
        if project_root is None or not str(project_root).strip():
            return None
        path = Path(project_root).expanduser()
        try:
            return path.resolve()
        except OSError:
            return path.absolute()

    def _search_dirs(self) -> list[tuple[str, Path]]:
        from backend.config import load_config_layer_stack

        stack = self._config_stack if self._config_stack is not None else load_config_layer_stack(cwd=self._project_root)
        dirs: list[tuple[str, Path]] = []
        plugin_only = self._plugin_only_customization(stack)
        workspace_ancestors = self._workspace_ancestors(stack)
        # Order roots from nearest workspace scope to user, plugin, bundled/system,
        # and admin/managed fallbacks (aligned with codex-rs/ext/skills/src/host_roots.rs).
        dirs.extend(("workspace", path / ".minicode" / "skills") for path in workspace_ancestors)
        dirs.extend(("workspace", path / ".agents" / "skills") for path in workspace_ancestors)
        dirs.append(("user", get_minicode_config_home_dir() / "skills"))
        dirs.append(("user", Path.home() / ".agents" / "skills"))
        dirs.extend(("user", path) for path in self._extra_roots)
        dirs.extend(self._plugin_search_dirs(stack))
        dirs.append(("builtin", get_minicode_config_home_dir() / "skills" / ".bundled"))
        dirs.append(("builtin", PROJECT_ROOT / "skills"))
        dirs.append(("managed", _get_managed_minicode_dir() / "skills"))

        if plugin_only:
            dirs = [
                (level, path)
                for level, path in dirs
                if level.startswith("plugin")
                or level in {"managed", "builtin"}
            ]
        return self._dedupe_search_dirs(dirs)

    @staticmethod
    def _dedupe_search_dirs(dirs: list[tuple[str, Path]]) -> list[tuple[str, Path]]:
        deduped: list[tuple[str, Path]] = []
        seen: set[Path] = set()
        for level, path in dirs:
            expanded = path.expanduser()
            key = expanded.resolve() if expanded.exists() else expanded.absolute()
            if key in seen:
                continue
            seen.add(key)
            deduped.append((level, expanded))
        return deduped

    def _plugin_only_customization(self, stack: Any = None) -> bool:
        try:
            from backend.config import load_config_layer_stack

            stack = stack if stack is not None else self._config_stack if self._config_stack is not None else load_config_layer_stack(cwd=self._project_root)
            return stack.requirements.restricts_customization_to_plugins("skills")
        except Exception:
            # A managed policy read failure must never silently widen the
            # search surface to user/project Skills.  Fail closed and leave a
            # diagnostic trail for operators.
            logger.warning(
                "Unable to determine managed plugin-only Skills policy; restricting to managed/plugin Skills",
                exc_info=True,
            )
            return True

    def _workspace_ancestors(self, stack: Any) -> list[Path]:
        current = self._project_root
        if current is None:
            return []
        from backend.config_layers import _find_project_root, _project_root_markers

        markers = _project_root_markers(stack.effective_non_project_config())
        repository_root = _find_project_root(current, markers)
        ancestors: list[Path] = []
        for candidate in (current, *current.parents):
            ancestors.append(candidate)
            if candidate == repository_root:
                break
        return ancestors

    def _plugin_search_dirs(self, stack: Any = None) -> list[tuple[str, Path]]:
        try:
            from backend.plugins.manager import PluginManager
        except Exception:
            return []

        dirs: list[tuple[str, Path]] = []
        try:
            from backend.config import load_config_layer_stack

            stack = stack if stack is not None else self._config_stack if self._config_stack is not None else load_config_layer_stack(cwd=self._project_root)
            flags = load_feature_flags(
                stack.effective_config(),
                managed_requirements=stack.requirements.feature_requirements,
            )
            snapshot = PluginManager(config_stack=stack).snapshot()
            self._plugin_snapshot = snapshot
            if not flags.enabled("plugin_skills"):
                return []
        except Exception:
            logger.warning("Unified plugin snapshot unavailable for Skills", exc_info=True)
            return []

        owned_roots = [
            (STATE_ROOT / "extensions" / "plugins").resolve(),
        ]
        explicit_roots = str(os.environ.get("MINICODE_PLUGINS_DIR") or "").strip()
        if explicit_roots:
            owned_roots.extend(Path(part).expanduser().resolve() for part in explicit_roots.split(os.pathsep) if part.strip())

        enabled_paths = {self._path_key(Path(str(plugin["path"]))) for plugin in snapshot.enabled_plugins}
        for plugin in snapshot.plugins:
            plugin_dir = Path(str(plugin.get("path") or ""))
            plugin_name = str(plugin.get("name") or plugin.get("id") or plugin_dir.name).strip()
            if not plugin_name or not plugin_dir.is_dir():
                continue
            resolved_plugin_dir = plugin_dir.resolve()
            if not any(
                resolved_plugin_dir == root or root in resolved_plugin_dir.parents for root in owned_roots
            ):
                continue
            from backend.plugins.manifest import plugin_skill_sources

            skills_dirs, direct_children = plugin_skill_sources(plugin_dir,
                [Path(str(path)) for path in plugin.get("manifest_paths", [])] or None,
                loaded_manifests=getattr(snapshot.payload, "capability_manifests", None))
            for skills_dir in skills_dirs:
                if skills_dir.is_dir():
                    skills_key = self._path_key(skills_dir)
                    dirs.append((f"plugin:{plugin_name}", skills_dir))
                    self._plugin_roots_by_skills_dir[skills_key] = resolved_plugin_dir
                    self._plugin_ids_by_skills_dir[skills_key] = str(plugin.get("id") or plugin_name)
                    if direct_children:
                        self._direct_skill_roots.add(skills_key)
                    if self._path_key(plugin_dir) not in enabled_paths:
                        self._disabled_plugin_roots.add(skills_key)
        return dirs

    def discover(self, *, discovery_cache: SkillDiscoveryCache | None = None) -> list[SkillMeta]:
        """
        Recursively discover Agent Skills, stopping at each skill root.

        只加载 Layer 1（frontmatter 元数据），不读正文。
        搜索目录保持既定优先级；同名 Skill 通过绝对路径区分。

        Returns:
            SkillMeta 列表（已去重，高优先级优先）
        """
        catalog: list[tuple[SkillMeta, str]] = []
        seen_paths: set[str] = set()
        seen_error_paths: set[str] = set()
        discovery_errors: list[dict[str, str]] = []
        from backend.config import load_config_layer_stack

        stack = self._config_stack if self._config_stack is not None else load_config_layer_stack(cwd=self._project_root)
        self._skills_configuration = skills_configuration_from_stack(stack)
        self._direct_skill_roots.clear()
        self._disabled_plugin_roots.clear()
        self._plugin_roots_by_skills_dir.clear()
        self._plugin_ids_by_skills_dir.clear()
        self._plugin_snapshot = None

        # Search roots are already ordered from nearest workspace scope to
        # user/system fallbacks. Keep same-name skills as distinct catalog
        # entries so an exact structured path can select either one.
        for level, base_dir in self._search_dirs():
            if not base_dir.exists():
                continue

            root_key = self._path_key(base_dir)
            agent_plugin = root_key in self._direct_skill_roots
            plugin_enabled = root_key not in self._disabled_plugin_roots
            root_errors: list[dict[str, str]] = []
            if discovery_cache is None:
                metas = [
                    meta
                    for path in self.skill_files_for_root(base_dir, direct_children=agent_plugin)
                    if (meta := _parse_frontmatter_collecting_errors(self, path, level, root_errors)) is not None
                ]
            else:
                metas, root_errors = discovery_cache.read_with_errors(self, level, base_dir, agent_plugin)
            for err in root_errors:
                err_path = str(err.get("path") or "").strip()
                if not err_path:
                    continue
                err_key = self._path_key(Path(err_path))
                if err_key in seen_error_paths:
                    continue
                seen_error_paths.add(err_key)
                discovery_errors.append({"path": err_path, "message": str(err.get("message") or "Invalid skill")})
            for meta in metas:
                if meta:
                    meta.alias_root = base_dir
                    meta.agent_plugin = agent_plugin
                    meta.plugin_enabled = plugin_enabled
                    # The manifest owns the namespace; the captured inventory
                    # separately owns canonical plugin identity and enablement.
                    meta.plugin_id = self._plugin_ids_by_skills_dir.get(root_key)
                    if meta.products and "codex" not in meta.products:
                        continue
                    path_key = self._path_key(meta.source_path)
                    if not self._role_allows(meta, source_path_key=path_key) or (
                        meta.source_level == "builtin" and not self._skills_configuration.bundled_enabled
                    ):
                        continue
                    if path_key in seen_paths:
                        continue
                    seen_paths.add(path_key)
                    catalog.append((meta, path_key))

        disabled_paths: set[str] = set()
        for kind, value, enabled in self._skills_configuration.rules:
            rule_path_key = self._path_key(Path(value)) if kind == "path" else None
            matched = [path_key for meta, path_key in catalog if
                (kind == "name" and (meta.original_name or meta.name) == value)
                or (kind == "path" and path_key == rule_path_key)]
            if kind == "path":
                matched.append(rule_path_key)
            if enabled:
                disabled_paths.difference_update(matched)
            else:
                disabled_paths.update(matched)
        self._settings_catalog = [(meta, path_key not in disabled_paths) for meta, path_key in catalog]
        catalog = [(meta, path_key) for meta, path_key in catalog if meta.plugin_enabled and path_key not in disabled_paths]

        self._catalog = [meta for meta, _path_key in catalog]
        self._discovery_errors = discovery_errors
        self._discovered = True
        self._discovery_config_fingerprint = stack.fingerprint
        self._discovery_config_stack = stack
        self._path_cache = {path_key: meta for meta, path_key in catalog}
        self._logical_path_cache = {}
        for meta, path_key in catalog:
            self._logical_path_cache[path_key] = meta
            if meta.logical_source_path is not None:
                self._logical_path_cache[self._logical_path_key(meta.logical_source_path)] = meta
            self._logical_path_cache[self._logical_path_key(meta.source_path)] = meta
        self._full_cache.clear()
        logger.info("发现 %d 个 Skills: %s", len(catalog), ", ".join(meta.name for meta in self._catalog))
        return list(self._catalog)

    @staticmethod
    def skill_files_for_root(base_dir: Path, *, direct_children: bool) -> list[Path]:
        if direct_children:
            with os.scandir(base_dir) as entries:
                return sorted(Path(child.path) / "SKILL.md" for child in entries
                    if not child.name.startswith(".") and child.is_dir() and (Path(child.path) / "SKILL.md").is_file())
        return SkillLoader._discover_skill_files(base_dir)

    @staticmethod
    def _discover_skill_files(base_dir: Path) -> list[Path]:
        """Apply progressive-discovery semantics to one skill root.

        A directory containing ``SKILL.md`` is a complete skill and is not
        traversed further.  Container directories may nest skills (notably
        nested container layouts). Resolve
        directory identities so linked directory trees cannot create cycles.
        """
        pending = deque([(base_dir, None)])
        seen_dirs: set[str] = set()
        found: list[Path] = []
        excluded = {".git", ".hg", ".svn", "node_modules", "__pycache__"}

        while pending:
            current, identity = pending.popleft()
            if identity is None:
                try:
                    identity = os.path.normcase(str(current.resolve()))
                except OSError:
                    identity = os.path.normcase(str(current.absolute()))
            if identity in seen_dirs:
                continue
            seen_dirs.add(identity)

            skill_file = current / "SKILL.md"
            if skill_file.is_file():
                found.append(skill_file)
                continue

            try:
                with os.scandir(current) as entries:
                    children = []
                    for child in entries:
                        if child.name.startswith(".") or child.name in excluded or not child.is_dir():
                            continue
                        # An ordinary child's identity follows its resolved
                        # parent. Only links/junctions require another resolve.
                        linked = child.is_symlink() or (os.name == "nt" and
                            child.stat(follow_symlinks=False).st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
                        child_identity = None if linked else os.path.normcase(os.path.join(identity, child.name))
                        children.append((Path(child.path), child_identity))
                    children.sort(key=lambda item: item[0].name.casefold())
            except OSError:
                continue
            pending.extend(children)

        return found

    @staticmethod
    def _meta_matches_skill_name(meta: SkillMeta, skill_name: str) -> bool:
        target = skill_name.strip().casefold()
        if not target:
            return True
        if meta.name.casefold() == target:
            return True
        if meta.original_name and meta.original_name.casefold() == target and ":" not in target:
            return True
        return False

    def load_full(self, skill_name: str, source_path: str | Path | None = None) -> SkillFull | None:
        """
        加载 Skill 的 Layer 2 内容。

        Args:
            skill_name: Skill 名称

        Returns:
            SkillFull（含完整正文）或 None
        """
        # 检查缓存
        # 需要先 discover
        if not self._discovered:
            self.discover()

        meta = self.get_meta_by_path(source_path) if source_path else self.get_unambiguous_meta(skill_name)
        if not meta:
            logger.warning("Skill '%s' 不存在或名称不唯一", skill_name)
            return None
        if source_path and skill_name and not self._meta_matches_skill_name(meta, skill_name):
            logger.warning(
                "Skill '%s' ownership mismatch at %s (discovered owner: '%s')",
                skill_name,
                source_path,
                meta.name,
            )
            return None
        return self._load_full_meta(meta)

    def load_settings_full(self, source_path: str | Path) -> tuple[SkillFull, bool] | None:
        """Read an exact registered Skill for details, including disabled entries."""
        logical_key = self._logical_path_key(Path(source_path))
        path_key = self._path_key(Path(source_path))
        entry = next(
            (
                entry
                for entry in self.list_settings_metas()
                if self._logical_path_key(entry[0].source_path) == logical_key
                or (entry[0].logical_source_path is not None and self._logical_path_key(entry[0].logical_source_path) == logical_key)
                or self._path_key(entry[0].canonical_path or entry[0].source_path) == path_key
            ),
            None,
        )
        if entry is None:
            return None
        meta, enabled = entry
        full = self._load_full_meta(meta)
        return (full, enabled) if full is not None else None

    def _load_full_meta(self, meta: SkillMeta) -> SkillFull | None:
        # Read from the discovery-time canonical path without re-resolving symlinks.
        skill_file = meta.canonical_path or meta.source_path
        cache_key = self._logical_path_key(skill_file)
        if cache_key in self._full_cache:
            return self._full_cache[cache_key]

        # 读取完整文件
        try:
            with skill_file.open(encoding="utf-8-sig", newline="") as stream:
                raw = stream.read()
            content = self._extract_body(raw)
        except (OSError, UnicodeDecodeError) as exc:
            logger.error("读取 %s 失败: %s", skill_file, exc)
            return None

        full = SkillFull(meta=meta, content=content, raw_content=raw)
        self._full_cache[cache_key] = full

        logger.info(
            "加载 Skill '%s' Layer 2: ~%d tokens",
            meta.name, full.token_estimate,
        )
        return full

    def get_all_layer1(self) -> str:
        """
        获取所有 Skill 的 Layer 1 摘要。

        用于始终注入 context，让 LLM 知道可用的 Skill。

        Returns:
            格式化的 Skill 列表（每个 ~20 tokens）
        """
        if not self._discovered:
            self.discover()

        if not self._catalog:
            return ""

        lines = []
        for meta in self._catalog:
            if not meta.allow_implicit_invocation:
                continue
            lines.append(meta.to_layer1_summary())
        return "\n".join(lines)

    def list_skill_names(self) -> list[str]:
        """列出所有 Skill 名称。"""
        if not self._discovered:
            self.discover()
        return list(dict.fromkeys(meta.name for meta in self._catalog))

    def list_metas(self) -> list[SkillMeta]:
        if not self._discovered:
            self.discover()
        return list(self._catalog)

    def list_settings_metas(self) -> list[tuple[SkillMeta, bool]]:
        """Registered inventory includes disabled entries without admitting them."""
        if not self._discovered:
            self.discover()
        return list(self._settings_catalog)

    def get_metas(self, skill_name: str) -> list[SkillMeta]:
        if not self._discovered:
            self.discover()
        target = skill_name.casefold()
        return [meta for meta in self._catalog if meta.name.casefold() == target]

    def get_unambiguous_meta(self, skill_name: str) -> SkillMeta | None:
        matches = self.get_metas(skill_name)
        return matches[0] if len(matches) == 1 else None

    def get_invocation_meta(self, skill_name: str) -> SkillMeta | None:
        """Resolve an invocation only when its name has one canonical owner."""
        matches = self.get_metas(skill_name)
        return matches[0] if len(matches) == 1 else None

    def get_meta_by_path(self, source_path: str | Path | None) -> SkillMeta | None:
        if source_path is None:
            return None
        if not self._discovered:
            self.discover()
        candidate = Path(source_path)
        # Prefer the discovery-time frozen logical mapping before resolving symlinks
        # so a retargeted symlink cannot silently switch skill ownership.
        logical_hit = self._logical_path_cache.get(self._logical_path_key(candidate))
        if logical_hit is not None:
            return logical_hit
        return self._path_cache.get(self._path_key(candidate))

    def get_meta(self, skill_name: str) -> SkillMeta | None:
        """获取 Skill 元数据。"""
        return self.get_unambiguous_meta(skill_name)

    @staticmethod
    def _logical_path_key(path: Path) -> str:
        return os.path.normcase(os.path.normpath(os.path.abspath(str(path.expanduser()))))

    @staticmethod
    def _path_key(path: Path) -> str:
        try:
            resolved = path.expanduser().resolve()
        except OSError:
            resolved = path.expanduser().absolute()
        return os.path.normcase(str(resolved))

    # ── 解析辅助 ──────────────────────────────────────

    def _plugin_root_for_skill_file(self, canonical_file: Path) -> Path | None:
        for skills_key, plugin_root in self._plugin_roots_by_skills_dir.items():
            try:
                skills_dir = Path(skills_key)
                canonical_file.relative_to(skills_dir)
                return plugin_root
            except ValueError:
                continue
        return None

    def _parse_frontmatter(
        self,
        skill_file: Path,
        level: str,
        *,
        plugin_root: Path | None = None,
    ) -> SkillMeta | None:
        """
        解析 SKILL.md 的 YAML frontmatter。

        只读取 frontmatter 部分（--- 之间的内容），不读正文。
        """
        logical_file = skill_file
        try:
            canonical_file = skill_file.expanduser().resolve()
        except OSError:
            canonical_file = skill_file.expanduser().absolute()
        try:
            fm = parse_skill_frontmatter(
                canonical_file.read_text(encoding="utf-8-sig"), logical_file.parent.name,
            )
        except (OSError, UnicodeDecodeError, ValueError) as exc:
            logger.warning("Ignoring invalid skill %s: %s", skill_file, exc)
            sink = getattr(_PARSE_ERROR_STATE, "sink", None)
            if isinstance(sink, list):
                sink.append({"path": str(skill_file), "message": str(exc) or type(exc).__name__})
            return None
        name = fm["name"]
        if len(name) > 64:
            msg = f"Invalid skill name: exceeds 64 characters ({len(name)})"
            logger.warning("Ignoring invalid skill %s: %s", skill_file, msg)
            sink = getattr(_PARSE_ERROR_STATE, "sink", None)
            if isinstance(sink, list):
                sink.append({"path": str(skill_file), "message": msg})
            return None
        description = fm["description"]
        for warning in self._skill_name_warnings(name, logical_file.parent.name):
            logger.warning("Skill metadata warning for %s: %s", skill_file, warning)
        if len(description) > 1024:
            logger.warning(
                "Skill metadata warning for %s: description exceeds 1024 characters (%d)",
                skill_file,
                len(description),
            )

        plugin_namespace = level.split(":", 1)[1] if level.startswith("plugin:") else ""
        qualified_name = f"{plugin_namespace}:{name}" if plugin_namespace else name
        agent_meta = self._load_skill_metadata(canonical_file.parent)
        interface = agent_meta.get("interface") if isinstance(agent_meta.get("interface"), dict) else {}
        policy = agent_meta.get("policy") if isinstance(agent_meta.get("policy"), dict) else {}
        dependencies = agent_meta.get("dependencies") if isinstance(agent_meta.get("dependencies"), dict) else {}
        dependency_tools = dependencies.get("tools") if isinstance(dependencies.get("tools"), list) else []
        mcp_dependency_specs = []
        for item in dependency_tools:
            if (
                not isinstance(item, dict)
                or str(item.get("type") or "").strip().lower() != "mcp"
                or not str(item.get("value") or "").strip()
            ):
                continue
            spec = {
                key: item[key]
                for key in ("value", "transport", "url", "command", "oauth_callback_port")
                if key in item
            }
            oauth = item.get("oauth")
            if isinstance(oauth, dict):
                raw_port = oauth.get("callback_port", oauth.get("callbackPort"))
                if isinstance(raw_port, int) and not isinstance(raw_port, bool) and 1 <= raw_port <= 65535:
                    spec["oauth_callback_port"] = raw_port
            mcp_dependency_specs.append(spec)
        mcp_dependencies = list(dict.fromkeys(
            str(item["value"]).strip() for item in mcp_dependency_specs
        ))
        disable_model_invocation = self._to_bool(
            fm.get("disable-model-invocation", False),
            default=False,
        )
        icon_values = (interface.get("icon_small"), interface.get("icon_large"))
        asset_root = canonical_file.parent
        resolved_plugin_root = (
            plugin_root
            if plugin_root is not None
            else (self._plugin_root_for_skill_file(canonical_file) if plugin_namespace else None)
        )
        fm_metadata = fm.get("metadata") if isinstance(fm.get("metadata"), dict) else {}
        fm_short_desc = self._metadata_text(
            fm_metadata.get("short-description") or fm_metadata.get("short_description")
        )
        fm_title = self._metadata_text(fm.get("title"))
        fallback_display = fm_title if fm_title and fm_title != name else ""

        return SkillMeta(
            name=qualified_name,
            description=description,
            display_name=(
                self._metadata_text(interface.get("display_name")) or fallback_display
            ),
            short_description=self._metadata_text(interface.get("short_description")) or fm_short_desc,
            icon=self._safe_skill_asset(asset_root, icon_values[0], plugin_root=resolved_plugin_root),
            icon_large=self._safe_skill_asset(asset_root, icon_values[1], plugin_root=resolved_plugin_root),
            brand_color=self._safe_brand_color(interface.get("brand_color")),
            mcp_dependencies=mcp_dependencies,
            mcp_dependency_specs=mcp_dependency_specs,
            allow_implicit_invocation=(
                self._to_bool(policy.get("allow_implicit_invocation", True), default=True)
                and not disable_model_invocation
            ),
            user_invocable=self._to_bool(fm.get("user-invocable", True), default=True),
            default_prompt=self._metadata_text(interface.get("default_prompt")),
            source_path=logical_file,
            canonical_path=canonical_file,
            logical_source_path=logical_file,
            source_level="plugin" if plugin_namespace else level,
            products=tuple(policy.get("products", [])),
            original_name=name,
        )

    @staticmethod
    def _skill_name_warnings(name: str, parent_dir_name: str) -> list[str]:
        """Validate skill names diagnostically while preserving discoverability."""

        warnings: list[str] = []
        if name != parent_dir_name:
            warnings.append(f'name "{name}" does not match parent directory "{parent_dir_name}"')
        if len(name) > 64:
            warnings.append(f"name exceeds 64 characters ({len(name)})")
        if not re.fullmatch(r"[a-z0-9-]+", name):
            warnings.append("name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)")
        if name.startswith("-") or name.endswith("-"):
            warnings.append("name must not start or end with a hyphen")
        if "--" in name:
            warnings.append("name must not contain consecutive hyphens")
        return warnings

    @staticmethod
    def _load_skill_metadata(skill_dir: Path) -> dict[str, Any]:
        path = skill_dir / "agents" / "openai.yaml"
        if not path.is_file():
            return {}
        try:
            from backend.skills.frontmatter import parse_skill_yaml

            payload = parse_skill_yaml(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, yaml.YAMLError) as exc:
            logger.warning("Ignoring invalid skill metadata %s: %s", path, exc)
            return {}
        if not isinstance(payload, dict):
            return {}
        cleaned = dict(payload)
        policy = cleaned.get("policy")
        if policy is not None and not isinstance(policy, dict):
            # Ignore only the invalid policy block so valid interface and
            # dependency fields survive (mirrors codex-rs interface_tests.rs).
            logger.warning("Ignoring invalid Skill policy metadata %s", path)
            cleaned.pop("policy", None)
        elif isinstance(policy, dict):
            cleaned_policy = dict(policy)
            raw_products = cleaned_policy.get("products")
            if raw_products is not None:
                if not isinstance(raw_products, list):
                    logger.warning("Ignoring invalid Skill products metadata %s", path)
                    cleaned_policy.pop("products", None)
                else:
                    valid_products = [p for p in raw_products if p in {"codex", "chatgpt", "atlas"}]
                    if len(valid_products) != len(raw_products):
                        logger.warning("Ignoring unknown Skill products entries in %s", path)
                    cleaned_policy["products"] = valid_products
            cleaned["policy"] = cleaned_policy
        return cleaned

    @staticmethod
    def _safe_brand_color(value: Any) -> str:
        text = SkillLoader._metadata_text(value)
        if not text:
            return ""
        if re.fullmatch(r"#[0-9A-Fa-f]{6}", text):
            return text
        logger.warning("Ignoring invalid Skill brand_color %r (expected #RRGGBB)", text)
        return ""

    @staticmethod
    def _safe_skill_asset(
        resolved_skill_dir: Path,
        value: Any,
        *,
        plugin_root: Path | None = None,
    ) -> str:
        if not isinstance(value, str) or not value.strip():
            return ""
        candidate = (resolved_skill_dir / value).resolve()
        try:
            candidate.relative_to(resolved_skill_dir)
            return str(candidate) if candidate.is_file() else ""
        except ValueError:
            pass
        # PluginShared policy (codex-rs/skills/src/interface.rs): plugin skills
        # may reference shared icons under `<plugin_root>/assets/`.
        if plugin_root is not None:
            shared_assets_dir = (plugin_root.resolve() / "assets").resolve()
            try:
                candidate.relative_to(shared_assets_dir)
                return str(candidate) if candidate.is_file() else ""
            except ValueError:
                pass
        return ""

    @staticmethod
    def _metadata_text(value: Any, fallback: str = "") -> str:
        """Return scalar frontmatter text without letting malformed YAML escape."""
        if value is None:
            return fallback
        if isinstance(value, (str, int, float, bool)):
            return str(value).strip()
        return ""

    @staticmethod
    def _extract_body(raw: str) -> str:
        """从 SKILL.md 提取正文（去掉 frontmatter）。"""
        # 去掉 frontmatter
        body = re.sub(r"^---\s*\n.*?\n---\s*\n?", "", raw, count=1, flags=re.DOTALL)
        return body.strip()

    @staticmethod
    def _to_bool(val: Any, *, default: bool) -> bool:
        """Parse YAML-ish booleans from the lightweight frontmatter parser."""
        if isinstance(val, bool):
            return val
        if isinstance(val, str):
            normalized = val.strip().lower()
            if normalized in {"true", "yes", "1", "on"}:
                return True
            if normalized in {"false", "no", "0", "off"}:
                return False
        return default


def watchable_project_skill_roots(
    project_root: Path | str | None,
    *,
    config_stack: Any = None,
) -> tuple[Path, ...]:
    """Return watchable local project Skill directories (excluding builtin/plugin/system)."""
    loader = SkillLoader(project_root=project_root)
    if loader._project_root is None:
        return ()
    from backend.config import load_config_layer_stack

    stack = config_stack if config_stack is not None else load_config_layer_stack(cwd=loader._project_root)
    if loader._plugin_only_customization(stack):
        return ()
    roots: list[Path] = []
    seen: set[Path] = set()
    for ancestor in loader._workspace_ancestors(stack):
        for candidate in (ancestor / ".agents" / "skills", ancestor / ".minicode" / "skills"):
            resolved = candidate.expanduser().resolve(strict=False)
            if resolved in seen:
                continue
            seen.add(resolved)
            roots.append(resolved)
    return tuple(roots)
