"""Codex-parity Cloud & unified multi-authority Skill catalog, cache, merge, and routing."""
from __future__ import annotations

import asyncio
from collections.abc import Callable, Iterable, Mapping
from copy import deepcopy
from dataclasses import dataclass, field
import hashlib
import json
from pathlib import Path
import re
import time
from typing import Any, Literal
from urllib.parse import unquote, urlsplit

from backend.skills.environment_catalog import ExecutorSkillCatalog, ExecutorSkillEntry
from backend.workspace.executor_paths import ExecutorPath

CODEX_APPS_MCP_SERVER_NAME = "codex_apps"
MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024
MAX_SKILL_RESOURCE_CONTENT_BYTES = 1024 * 1024
MAX_CACHED_CLOUD_RESOURCES = 100
MAX_CACHED_CLOUD_CONTENT_BYTES = 8 * 1024 * 1024
MAX_HANDLE_BYTES = 2048
MAX_SKILL_RESPONSE_BYTES = 512 * 1024
MAX_INSTALLATIONS_RESPONSE_BYTES = 8 * 1024
MAX_INSTALLATION_METADATA_BYTES = 1024
MAX_SKILLS_PER_PAGE = 20
MAX_SKILL_NAME_BYTES = 256
MAX_WARNING_COUNT = 4
MAX_WARNING_BYTES = 256
MAX_ALIAS_ROOTS = 2048
MAX_ALIAS_BYTES = 16 * 1024
CATALOG_REFRESH_BACKOFF_INITIAL_SECONDS = 30.0
CATALOG_REFRESH_BACKOFF_MAX_SECONDS = 300.0
MAX_TURN_ACCEPTED_AUTH_ENTRIES = 256
OVERSIZED_ENTRY_WARNING = "Some skills were omitted because their metadata is too large."

SkillSourceKind = Literal["host", "executor", "cloud"]


class SkillProviderError(ValueError):
    """Raised when a skill provider cannot load, list, or read a resource."""


def _json_dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _serialized_len(value: Any) -> int:
    return len(_json_dumps(value).encode("utf-8"))


def _fingerprint(value: Any) -> str:
    return hashlib.sha256(_json_dumps(value).encode("utf-8")).hexdigest()[:16]


def utf8_prefix(value: str, maximum_bytes: int) -> str:
    encoded = value.encode("utf-8")
    end = min(len(encoded), maximum_bytes)
    while 0 < end < len(encoded) and (encoded[end] & 0xC0) == 0x80:
        end -= 1
    return encoded[:end].decode("utf-8")


def truncate_description(value: str, maximum_chars: int = 1024) -> str:
    if len(value) <= maximum_chars:
        return value
    return value[: maximum_chars - 3] + "..."


def is_bounded_handle(value: Any, max_bytes: int = MAX_HANDLE_BYTES) -> bool:
    if not isinstance(value, str) or not value:
        return False
    if len(value.encode("utf-8")) > max_bytes:
        return False
    return not any(ord(ch) < 32 or 127 <= ord(ch) <= 159 for ch in value)


def validate_handle(name: str, value: Any, max_bytes: int = MAX_HANDLE_BYTES) -> str:
    if is_bounded_handle(value, max_bytes):
        return value
    raise ValueError(
        f"{name} must be non-empty, contain no control characters, and be at most {max_bytes} bytes"
    )


def relative_resource_path(package: str, resource: str) -> str | None:
    """Validate that ``resource`` is strictly nested under ``package`` with safe segments."""
    if not isinstance(package, str) or not isinstance(resource, str) or not package:
        return None
    prefix = package.rstrip("/") + "/"
    if not resource.startswith(prefix):
        return None
    relative = resource[len(prefix) :]
    if not relative or "\\" in relative or "\0" in relative:
        return None
    if (
        urlsplit(relative).scheme
        or re.match(r"^[A-Za-z]:", relative)
        or relative == "~"
        or relative.startswith("~/")
    ):
        return None
    for part in relative.split("/"):
        decoded = unquote(part)
        if (
            part in {"", ".", ".."}
            or decoded in {"", ".", ".."}
            or "/" in decoded
            or "\\" in decoded
            or "\0" in decoded
        ):
            return None
    return relative


@dataclass(frozen=True)
class SkillAuthority:
    kind: SkillSourceKind
    id: str

    def to_tool_authority(self) -> dict[str, str] | None:
        if self.kind == "cloud" and self.id == CODEX_APPS_MCP_SERVER_NAME:
            return {"kind": "cloud"}
        if self.kind == "executor":
            return {"kind": "executor", "id": self.id}
        return None


@dataclass
class SkillSourceLocation:
    authority: SkillAuthority
    package: str
    main_resource: str
    display_path: str | None = None
    plugin_id: str | None = None
    enabled: bool = True
    alias_root: str | None = None
    prompt_visible: bool = True
    environment_id: str | None = None
    skill_root: str | None = None

    def to_installation_location(self) -> dict[str, str] | None:
        if not self.enabled:
            return None
        if self.authority.kind == "cloud":
            return {"package": self.package, "resource": self.main_resource}
        if self.authority.kind == "executor":
            if not self.environment_id or not self.skill_root:
                return None
            return {
                "environment_id": self.environment_id,
                "skill_root": self.skill_root,
            }
        return None


@dataclass
class SkillCatalogEntry:
    package: str
    authority: SkillAuthority
    name: str
    description: str
    main_resource: str
    display_path: str | None = None
    plugin_id: str | None = None
    remote_plugin_id: str | None = None
    sources: list[SkillSourceLocation] = field(default_factory=list)
    alias_root: str | None = None
    enabled: bool = True
    prompt_visible: bool = True
    environment_id: str | None = None
    skill_root: str | None = None

    def is_model_visible(self) -> bool:
        return self.enabled and self.prompt_visible

    def primary_source(self) -> SkillSourceLocation:
        return SkillSourceLocation(
            authority=self.authority,
            package=self.package,
            main_resource=self.main_resource,
            display_path=self.display_path,
            plugin_id=self.plugin_id,
            enabled=self.enabled,
            alias_root=self.alias_root,
            prompt_visible=self.prompt_visible,
            environment_id=self.environment_id,
            skill_root=self.skill_root,
        )

    def source_locations(self) -> list[SkillSourceLocation]:
        return [self.primary_source(), *self.sources]


@dataclass
class SkillCatalog:
    entries: list[SkillCatalogEntry] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    is_partial: bool = False

    def push_entry(self, entry: SkillCatalogEntry) -> None:
        for existing in self.entries:
            if (
                existing.authority == entry.authority
                and existing.package == entry.package
                and existing.environment_id == entry.environment_id
            ):
                return
        self.entries.append(entry)

    def extend(self, other: SkillCatalog) -> None:
        for entry in other.entries:
            self.push_entry(entry)
        self.warnings.extend(other.warnings)
        self.is_partial = self.is_partial or other.is_partial


@dataclass(frozen=True)
class SkillReadResult:
    resource: str
    contents: str


@dataclass(frozen=True)
class SelectedPluginInfo:
    plugin_id: str
    selected_root_id: str | None = None


@dataclass(frozen=True)
class SelectedPluginSnapshot:
    plugins: tuple[SelectedPluginInfo, ...] = ()
    disabled_plugin_ids: frozenset[str] = frozenset()


def apply_plugin_denials(catalog: SkillCatalog, snapshot: SelectedPluginSnapshot) -> None:
    """Apply plugin denials and require accepted Cloud/executor roots before merging."""
    for skill in catalog.entries:
        if skill.authority.kind not in {"cloud", "executor"}:
            continue
        # Standalone skills do not require plugin acceptance.
        if skill.remote_plugin_id is None and skill.plugin_id is None:
            continue
        if skill.authority.kind == "executor":
            if not skill.environment_id or not skill.plugin_id:
                skill.enabled = False
                continue
            root_id = f"{skill.environment_id}:{skill.plugin_id}"
            accepted = any(
                plugin.selected_root_id == root_id for plugin in snapshot.plugins
            )
        else:
            if not skill.remote_plugin_id:
                skill.enabled = False
                continue
            accepted = any(
                plugin.selected_root_id is None
                and plugin.plugin_id == skill.remote_plugin_id
                for plugin in snapshot.plugins
            )
        remote_allowed = (
            skill.remote_plugin_id is None
            or skill.remote_plugin_id not in snapshot.disabled_plugin_ids
        )
        local_allowed = (
            skill.plugin_id is None
            or skill.plugin_id not in snapshot.disabled_plugin_ids
        )
        skill.enabled = bool(skill.enabled and remote_allowed and local_allowed and accepted)


def _remote_key(entry: SkillCatalogEntry) -> tuple[str, str] | None:
    if entry.remote_plugin_id is None:
        return None
    return (entry.remote_plugin_id, entry.name)


def merge_catalogs(
    cloud: SkillCatalog | None,
    executor: SkillCatalog,
) -> SkillCatalog:
    """Merge V2 Cloud counterparts with executor entries.

    Matches executor entries by ``(remote_plugin_id, name)`` against Cloud entries.
    Unmatched remote executor skills are disabled only when the Cloud catalog is complete.
    """
    if cloud is None:
        return deepcopy(executor)
    merged = deepcopy(cloud)
    executor_copy = deepcopy(executor)
    cloud_is_partial = merged.is_partial
    merged.is_partial = merged.is_partial or executor_copy.is_partial
    cloud_entry_count = len(merged.entries)
    merged.warnings.extend(executor_copy.warnings)

    for entry in executor_copy.entries:
        key = _remote_key(entry)
        if key is None:
            merged.entries.append(entry)
            continue
        # Executor entries cannot authorize or merge with one another.
        cloud_entry = next(
            (
                candidate
                for candidate in merged.entries[:cloud_entry_count]
                if _remote_key(candidate) == key
            ),
            None,
        )
        if cloud_entry is None:
            if not cloud_is_partial:
                entry.enabled = False
                for source in entry.sources:
                    source.enabled = False
            merged.entries.append(entry)
            continue
        for source in [entry.primary_source(), *entry.sources]:
            source.enabled = bool(source.enabled and cloud_entry.enabled)
            already_present = any(
                existing.authority == source.authority
                and existing.package == source.package
                and existing.environment_id == source.environment_id
                for existing in cloud_entry.sources
            )
            if not already_present:
                cloud_entry.sources.append(source)
    return merged


# ---------------------------------------------------------------------------
# Frozen offline Cloud skill snapshot provider (provider/frozen_cloud.rs 1:1)
# ---------------------------------------------------------------------------

_SNAPSHOT_TOP_KEYS = frozenset({"skills"})
_SNAPSHOT_SKILL_REQUIRED_KEYS = frozenset(
    {"package", "name", "description", "alias_root", "main_resource", "resources"}
)
_SNAPSHOT_SKILL_ALLOWED_KEYS = _SNAPSHOT_SKILL_REQUIRED_KEYS | frozenset({"prompt_visible"})


class FrozenCloudSkillProvider:
    """Immutable cloud skill catalog and resources loaded once from JSON."""

    uses_mcp_resources: bool = False

    def __init__(
        self,
        catalog: SkillCatalog,
        resources: dict[str, dict[str, str]],
    ) -> None:
        self._catalog = catalog
        self._resources = resources

    @classmethod
    def from_file(cls, path: Path | str) -> FrozenCloudSkillProvider:
        target = Path(path)
        try:
            with target.open("rb") as handle:
                raw = handle.read(MAX_SNAPSHOT_BYTES + 1)
        except OSError as error:
            raise SkillProviderError(f"cannot read skill snapshot: {error}") from error
        return cls.from_json(raw)

    @classmethod
    def from_json(cls, data: bytes | str) -> FrozenCloudSkillProvider:
        raw = data.encode("utf-8") if isinstance(data, str) else bytes(data)
        if len(raw) > MAX_SNAPSHOT_BYTES:
            raise SkillProviderError("skill snapshot exceeds 64 MiB")
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as error:
            raise SkillProviderError(f"invalid skill snapshot: {error}") from error
        if not isinstance(parsed, dict) or set(parsed.keys()) != _SNAPSHOT_TOP_KEYS:
            raise SkillProviderError("invalid skill snapshot: expected object with only 'skills'")
        raw_skills = parsed["skills"]
        if not isinstance(raw_skills, list):
            raise SkillProviderError("invalid skill snapshot: 'skills' must be a list")

        catalog = SkillCatalog()
        resources_by_package: dict[str, dict[str, str]] = {}
        cloud_authority = SkillAuthority("cloud", CODEX_APPS_MCP_SERVER_NAME)

        for item in raw_skills:
            if not isinstance(item, dict):
                raise SkillProviderError("invalid skill snapshot: skill entry must be an object")
            keys = set(item.keys())
            unknown = keys - _SNAPSHOT_SKILL_ALLOWED_KEYS
            missing = _SNAPSHOT_SKILL_REQUIRED_KEYS - keys
            if unknown or missing:
                raise SkillProviderError(
                    f"invalid skill snapshot: unexpected fields ({sorted(unknown)}) or missing ({sorted(missing)})"
                )
            package = item["package"]
            name = item["name"]
            description = item["description"]
            alias_root = item["alias_root"]
            main_resource = item["main_resource"]
            prompt_visible = item.get("prompt_visible", True)
            resources = item["resources"]

            if (
                not isinstance(package, str)
                or not isinstance(name, str)
                or not isinstance(description, str)
                or not isinstance(alias_root, str)
                or not isinstance(main_resource, str)
                or not isinstance(prompt_visible, bool)
                or not isinstance(resources, dict)
            ):
                raise SkillProviderError("invalid skill snapshot: invalid field types")

            if (
                not alias_root.startswith("skill://")
                or relative_resource_path(alias_root, package) is None
                or not name.strip()
                or main_resource not in resources
            ):
                raise SkillProviderError("invalid skill package or resource")

            validated_resources: dict[str, str] = {}
            for res_id, contents in resources.items():
                if (
                    not isinstance(res_id, str)
                    or not isinstance(contents, str)
                    or relative_resource_path(package, res_id) is None
                    or len(contents.encode("utf-8")) > MAX_SKILL_RESOURCE_CONTENT_BYTES
                ):
                    raise SkillProviderError("invalid skill package or resource")
                validated_resources[res_id] = contents

            if package in resources_by_package:
                raise SkillProviderError("duplicate skill package")
            resources_by_package[package] = validated_resources

            catalog.entries.append(
                SkillCatalogEntry(
                    package=package,
                    authority=cloud_authority,
                    name=name,
                    description=description,
                    main_resource=main_resource,
                    display_path=package,
                    alias_root=alias_root,
                    enabled=True,
                    prompt_visible=prompt_visible,
                )
            )

        return cls(catalog=catalog, resources=resources_by_package)

    async def list(self, *, include_cloud_skills: bool = True) -> SkillCatalog:
        if not include_cloud_skills:
            return SkillCatalog()
        return deepcopy(self._catalog)

    async def read(
        self,
        *,
        authority: SkillAuthority,
        package: str,
        resource: str,
    ) -> SkillReadResult:
        if authority != SkillAuthority("cloud", CODEX_APPS_MCP_SERVER_NAME):
            raise SkillProviderError("invalid frozen skill authority")
        contents = self._resources.get(package, {}).get(resource)
        if contents is None:
            raise SkillProviderError("unknown frozen skill resource")
        return SkillReadResult(resource=resource, contents=contents)

    async def search(self, *_args: Any, **_kwargs: Any) -> Any:
        raise SkillProviderError("frozen skill snapshots do not support search")


# ---------------------------------------------------------------------------
# Cloud resource & catalog cache with auth generation tracking (H-03.3, H-03.6)
# ---------------------------------------------------------------------------


class CloudResourceCache:
    """Bounded in-memory cache of Cloud skill resource contents."""

    def __init__(
        self,
        *,
        max_entries: int = MAX_CACHED_CLOUD_RESOURCES,
        max_bytes: int = MAX_CACHED_CLOUD_CONTENT_BYTES,
    ) -> None:
        self._max_entries = max_entries
        self._max_bytes = max_bytes
        self._entries: dict[tuple[SkillAuthority, str, str], SkillReadResult] = {}
        self._contents_bytes = 0

    @property
    def entry_count(self) -> int:
        return len(self._entries)

    @property
    def contents_bytes(self) -> int:
        return self._contents_bytes

    def get(self, key: tuple[SkillAuthority, str, str]) -> SkillReadResult | None:
        return self._entries.get(key)

    def insert(
        self,
        key: tuple[SkillAuthority, str, str],
        result: SkillReadResult,
    ) -> SkillReadResult:
        existing = self._entries.get(key)
        if existing is not None:
            return existing
        size = len(result.contents.encode("utf-8"))
        next_bytes = self._contents_bytes + size
        if len(self._entries) >= self._max_entries or next_bytes > self._max_bytes:
            return result
        self._contents_bytes = next_bytes
        self._entries[key] = result
        return result


@dataclass
class CloudSkillGeneration:
    auth_cache_key: Any
    resource_cache_key: Any
    catalog: SkillCatalog | None = None


class CatalogRefreshBackoff:
    """Codex-parity monotonic exponential backoff (30s -> 300s) for failed cloud catalog refreshes."""

    def __init__(
        self,
        *,
        initial_seconds: float = CATALOG_REFRESH_BACKOFF_INITIAL_SECONDS,
        max_seconds: float = CATALOG_REFRESH_BACKOFF_MAX_SECONDS,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._initial_seconds = max(0.0, float(initial_seconds))
        self._max_seconds = max(self._initial_seconds, float(max_seconds))
        self._clock = clock or time.monotonic
        self._key: tuple[Any, Any] | None = None
        self._failures = 0
        self._next_retry_at = 0.0

    def is_active(self, key: tuple[Any, Any]) -> bool:
        if self._key != key or self._failures <= 0:
            return False
        return self._clock() < self._next_retry_at

    def record_failure(self, key: tuple[Any, Any]) -> float:
        if self._key != key:
            self._key = key
            self._failures = 0
        self._failures += 1
        delay = min(
            self._max_seconds,
            self._initial_seconds * (2 ** (self._failures - 1)),
        )
        self._next_retry_at = self._clock() + delay
        return delay

    def reset(self) -> None:
        self._key = None
        self._failures = 0
        self._next_retry_at = 0.0


class CloudSkillState:
    """Thread-scoped Cloud skill availability, generation-safe catalog cache, and read cache."""

    def __init__(
        self,
        provider: Any | None,
        *,
        cloud_skill_enabled: bool = True,
        has_local_environment: bool = False,
        auth_key_fn: Callable[[], Any] | None = None,
        resource_key_fn: Callable[[], Any] | None = None,
        max_cached_resources: int = MAX_CACHED_CLOUD_RESOURCES,
        max_cached_bytes: int = MAX_CACHED_CLOUD_CONTENT_BYTES,
    ) -> None:
        self.provider = provider
        self._cloud_skills_available = (provider is not None) and (not has_local_environment)
        self._cloud_skill_enabled = bool(cloud_skill_enabled)
        self._auth_key_fn = auth_key_fn
        self._resource_key_fn = resource_key_fn
        self._max_cached_resources = max_cached_resources
        self._max_cached_bytes = max_cached_bytes
        self._refresh_lock = asyncio.Lock()
        self._last_refresh_succeeded = False
        self._generation: CloudSkillGeneration | None = None
        self._resources = CloudResourceCache(
            max_entries=max_cached_resources, max_bytes=max_cached_bytes
        )
        self._turn_accepted_auth: dict[str, Any] = {}
        self._refresh_backoff = CatalogRefreshBackoff()

    @property
    def cloud_skills_available(self) -> bool:
        return self._cloud_skills_available

    @property
    def cloud_skill_enabled(self) -> bool:
        return self._cloud_skills_available and self._cloud_skill_enabled

    @property
    def configured_cloud_skill_enabled(self) -> bool:
        return self._cloud_skill_enabled

    @property
    def resource_cache(self) -> CloudResourceCache:
        return self._resources

    def set_cloud_skill_enabled(self, enabled: bool) -> None:
        next_enabled = bool(enabled)
        if self._cloud_skill_enabled != next_enabled:
            self._cloud_skill_enabled = next_enabled
            self._generation = None
            self._refresh_backoff.reset()
            self._resources = CloudResourceCache(
                max_entries=self._max_cached_resources,
                max_bytes=self._max_cached_bytes,
            )
            self._turn_accepted_auth.clear()

    def _record_turn_accepted_auth(self, turn_id: str, auth_key: Any) -> None:
        self._turn_accepted_auth.pop(turn_id, None)
        self._turn_accepted_auth[turn_id] = auth_key
        while len(self._turn_accepted_auth) > MAX_TURN_ACCEPTED_AUTH_ENTRIES:
            oldest = next(iter(self._turn_accepted_auth))
            self._turn_accepted_auth.pop(oldest, None)

    def _uses_mcp_resources(self) -> bool:
        return bool(getattr(self.provider, "uses_mcp_resources", True))

    def _current_auth_key(self) -> Any:
        if not self._uses_mcp_resources() or self._auth_key_fn is None:
            return None
        return self._auth_key_fn()

    def _current_resource_key(self) -> Any:
        if not self._uses_mcp_resources() or self._resource_key_fn is None:
            return None
        return self._resource_key_fn()

    def _is_generation_auth_current(self, generation: CloudSkillGeneration) -> bool:
        return generation.auth_cache_key == self._current_auth_key()

    def _prepare_generation(self) -> CloudSkillGeneration:
        auth_key = self._current_auth_key()
        if (
            self._generation is not None
            and self._generation.auth_cache_key == auth_key
        ):
            return self._generation
        generation = CloudSkillGeneration(
            auth_cache_key=auth_key,
            resource_cache_key=None,
            catalog=None,
        )
        self._generation = generation
        self._resources = CloudResourceCache(
            max_entries=self._max_cached_resources,
            max_bytes=self._max_cached_bytes,
        )
        return generation

    def available_cloud_catalog(self) -> SkillCatalog | None:
        if not self.cloud_skill_enabled:
            return None
        generation = self._generation
        if generation is None or not self._is_generation_auth_current(generation):
            return None
        if generation.catalog is None:
            return None
        return deepcopy(generation.catalog)

    async def refresh_cloud_catalog(self, *, turn_id: str | None = None) -> None:
        waited = self._refresh_lock.locked()
        async with self._refresh_lock:
            if not self.cloud_skill_enabled or self.provider is None:
                return
            generation = self._prepare_generation()
            if (
                turn_id is not None
                and self._is_generation_auth_current(generation)
                and generation.catalog is not None
                and turn_id in self._turn_accepted_auth
                and self._turn_accepted_auth[turn_id] == generation.auth_cache_key
            ):
                return
            resource_key = self._current_resource_key()
            backoff_key = (generation.auth_cache_key, resource_key)
            if self._refresh_backoff.is_active(backoff_key):
                return
            if turn_id is not None:
                self._turn_accepted_auth.pop(turn_id, None)
            if (
                self._is_generation_auth_current(generation)
                and generation.catalog is not None
                and (
                    (waited and self._last_refresh_succeeded)
                    or (not generation.catalog.is_partial and not generation.catalog.warnings)
                )
                and generation.resource_cache_key == resource_key
            ):
                self._refresh_backoff.reset()
                if turn_id is not None:
                    self._record_turn_accepted_auth(turn_id, generation.auth_cache_key)
                return

            self._last_refresh_succeeded = False
            try:
                fetched = await self.provider.list(include_cloud_skills=True)
            except Exception:
                if (
                    not self._is_generation_auth_current(generation)
                    or self._current_resource_key() != resource_key
                    or self._generation is not generation
                ):
                    # Ignore superseded errors.
                    return
                self._refresh_backoff.record_failure(backoff_key)
                raise

            fetched.entries.sort(key=lambda entry: entry.package)
            if (
                not self._is_generation_auth_current(generation)
                or self._current_resource_key() != resource_key
                or self._generation is not generation
            ):
                # Ignore superseded results.
                return

            self._refresh_backoff.reset()
            catalog = fetched
            if (
                catalog.is_partial
                and generation.catalog is not None
                and not generation.catalog.is_partial
            ):
                retained = deepcopy(generation.catalog)
                retained.is_partial = True
                catalog = retained
            else:
                self._resources = CloudResourceCache(
                    max_entries=self._max_cached_resources,
                    max_bytes=self._max_cached_bytes,
                )

            next_generation = CloudSkillGeneration(
                auth_cache_key=generation.auth_cache_key,
                resource_cache_key=resource_key,
                catalog=catalog,
            )
            self._generation = next_generation
            if turn_id is not None:
                self._record_turn_accepted_auth(turn_id, next_generation.auth_cache_key)
            self._last_refresh_succeeded = True

    async def read_cloud_skill(
        self,
        *,
        authority: SkillAuthority,
        package: str,
        resource: str,
    ) -> SkillReadResult:
        if not self.cloud_skill_enabled or self.provider is None:
            raise SkillProviderError("cloud skills are disabled")
        generation = self._prepare_generation()
        current_resource_key = self._current_resource_key()
        if not self._is_generation_auth_current(generation):
            raise SkillProviderError("cloud skill cache changed before read")
        if (
            generation.resource_cache_key is not None
            and generation.resource_cache_key != current_resource_key
        ):
            self._resources = CloudResourceCache(
                max_entries=self._max_cached_resources,
                max_bytes=self._max_cached_bytes,
            )
            raise SkillProviderError("cloud skill resource generation changed before read")
        cache_key = (authority, package, resource)
        cached = self._resources.get(cache_key)
        if cached is not None:
            return cached

        result = await self.provider.read(
            authority=authority,
            package=package,
            resource=resource,
        )
        if (
            not self._is_generation_auth_current(generation)
            or self._current_resource_key() != current_resource_key
            or self._generation is not generation
            or not self.cloud_skill_enabled
        ):
            raise SkillProviderError("cloud skill cache changed during read")
        if result.resource != resource:
            return result
        return self._resources.insert(cache_key, result)


# ---------------------------------------------------------------------------
# Source-scoped aliases (aliases.rs 1:1 — H-03.5)
# ---------------------------------------------------------------------------

_ALIAS_PREFIX_TO_SOURCE: dict[str, SkillSourceKind] = {
    "c": "cloud",
    "e": "executor",
    "r": "host",
}
_SOURCE_TO_ALIAS_PREFIX: dict[SkillSourceKind, str] = {
    "cloud": "c",
    "executor": "e",
    "host": "r",
}


def parse_alias_source(locator: str) -> SkillSourceKind | None:
    root, sep, suffix = locator.partition("/")
    if not sep or not suffix or len(root) < 2:
        return None
    prefix, index = root[0], root[1:]
    if not index.isascii() or not index.isdigit() or (len(index) > 1 and index.startswith("0")):
        return None
    return _ALIAS_PREFIX_TO_SOURCE.get(prefix)


class SkillCatalogAliases:
    """Append-only source-scoped root aliases (cN for cloud, eN for executor)."""

    def __init__(self) -> None:
        self._cloud: list[tuple[str, str]] = []
        self._cloud_known: set[str] = set()
        self._executor: list[tuple[str, str]] = []
        self._executor_known: set[str] = set()
        self._budget_roots = 0
        self._budget_bytes = 0

    def clone(self) -> SkillCatalogAliases:
        copied = SkillCatalogAliases()
        copied._cloud = list(self._cloud)
        copied._cloud_known = set(self._cloud_known)
        copied._executor = list(self._executor)
        copied._executor_known = set(self._executor_known)
        copied._budget_roots = self._budget_roots
        copied._budget_bytes = self._budget_bytes
        return copied

    def extend(self, source_kind: SkillSourceKind, roots: Iterable[str]) -> None:
        if source_kind == "cloud":
            plan, known, prefix = self._cloud, self._cloud_known, "c"
        elif source_kind == "executor":
            plan, known, prefix = self._executor, self._executor_known, "e"
        else:
            return
        for raw_root in roots:
            root = raw_root.rstrip("/")
            if not root or root in known:
                continue
            name = f"{prefix}{len(plan)}"
            cost = len(name.encode("utf-8")) + len(root.encode("utf-8")) + len("- `` = ``")
            if self._budget_roots >= MAX_ALIAS_ROOTS:
                break
            if cost > MAX_ALIAS_BYTES - self._budget_bytes:
                continue
            self._budget_roots += 1
            self._budget_bytes += cost
            known.add(root)
            plan.append((name, root))

    def mapping_for(self, source_kind: SkillSourceKind) -> dict[str, str]:
        if source_kind == "cloud":
            return dict(self._cloud)
        if source_kind == "executor":
            return dict(self._executor)
        return {}

    def all_mappings(self) -> dict[str, str]:
        return dict(self._cloud) | dict(self._executor)

    def resolve(self, locator: str) -> tuple[SkillSourceKind, str] | None:
        source_kind = parse_alias_source(locator)
        if source_kind not in {"cloud", "executor"}:
            return None
        alias_name, _, suffix = locator.partition("/")
        plan = self._cloud if source_kind == "cloud" else self._executor
        for name, root in plan:
            if name == alias_name:
                return source_kind, f"{root.rstrip('/')}/{suffix}"
        return None

    def shorten(self, source_kind: SkillSourceKind, locator: str) -> str | None:
        plan = self._cloud if source_kind == "cloud" else self._executor if source_kind == "executor" else ()
        matches = [
            (len(root), name, root)
            for name, root in plan
            if locator.startswith(root.rstrip("/") + "/")
        ]
        if not matches:
            return None
        _, name, root = max(matches)
        return name + locator[len(root.rstrip("/")) :]


# ---------------------------------------------------------------------------
# Unified Step Catalog & Tool Router (step_state.rs + tools/{list,read,installations}.rs)
# ---------------------------------------------------------------------------


def _executor_entry_to_catalog_entry(
    entry: ExecutorSkillEntry,
    executor_catalog: ExecutorSkillCatalog,
) -> SkillCatalogEntry:
    root = executor_catalog.roots.get(entry.authority_id)
    if root is not None:
        skill_root = root.uri(entry.main_path).parent.native
    else:
        skill_root = ExecutorPath.parse(entry.main_path).parent.native
    return SkillCatalogEntry(
        package=entry.package,
        authority=SkillAuthority("executor", entry.authority_id),
        name=entry.name,
        description=entry.description,
        main_resource=entry.main_resource,
        display_path=entry.package,
        plugin_id=getattr(entry, "plugin_id", None),
        remote_plugin_id=getattr(entry, "remote_plugin_id", None),
        alias_root=entry.alias_root,
        enabled=entry.enabled,
        prompt_visible=entry.allow_implicit_invocation,
        environment_id=entry.environment_id,
        skill_root=skill_root,
    )


def catalog_from_executor(executor_catalog: ExecutorSkillCatalog | None) -> SkillCatalog:
    if executor_catalog is None:
        return SkillCatalog()
    entries = [
        _executor_entry_to_catalog_entry(entry, executor_catalog)
        for entry in executor_catalog.entries
    ]
    return SkillCatalog(entries=entries, warnings=list(executor_catalog.warnings))


def _parse_pagination_cursor(
    cursor: str | None,
    expected_fingerprint: str,
    tool: str,
) -> int:
    if cursor is None:
        return 0
    if not isinstance(cursor, str) or ":" not in cursor:
        raise ValueError(f"{tool} cursor is invalid")
    fp, raw_offset = cursor.split(":", 1)
    if fp != expected_fingerprint:
        raise ValueError(f"{tool} cursor is stale; restart from the first page")
    if not raw_offset.isdigit():
        raise ValueError(f"{tool} cursor is invalid")
    return int(raw_offset)


def _utf8_char_boundary(encoded: bytes, offset: int) -> bool:
    return 0 <= offset <= len(encoded) and (
        offset == len(encoded) or (encoded[offset] & 0xC0) != 0x80
    )


def _ceil_utf8_boundary(encoded: bytes, offset: int) -> int:
    pos = min(len(encoded), max(0, offset))
    while pos < len(encoded) and (encoded[pos] & 0xC0) == 0x80:
        pos += 1
    return pos


def _floor_utf8_boundary(encoded: bytes, offset: int) -> int:
    pos = min(len(encoded), max(0, offset))
    while 0 < pos < len(encoded) and (encoded[pos] & 0xC0) == 0x80:
        pos -= 1
    return pos


def _validate_installation_source(source: Any) -> dict[str, str] | None:
    if source is None:
        return None
    if not isinstance(source, Mapping):
        raise ValueError("source must be an object")
    kind = source.get("kind")
    if kind == "cloud":
        if set(source.keys()) != {"kind"}:
            raise ValueError("cloud source accepts only 'kind'")
        return {"kind": "cloud"}
    if kind == "executor":
        if set(source.keys()) != {"kind", "environment_id"}:
            raise ValueError("executor source requires 'kind' and 'environment_id'")
        env_id = validate_handle("environment_id", source.get("environment_id"))
        return {"kind": "executor", "environment_id": env_id}
    raise ValueError("source.kind must be 'cloud' or 'executor'")


def _source_matches_filter(
    source: SkillSourceLocation,
    source_filter: Mapping[str, str] | None,
) -> bool:
    if not source.enabled:
        return False
    if source_filter is None:
        return True
    if source_filter["kind"] == "cloud":
        return source.authority.kind == "cloud"
    return (
        source.authority.kind == "executor"
        and source.environment_id == source_filter["environment_id"]
    )


class UnifiedSkillCatalog:
    """Step-scoped merged Cloud + Executor skill catalog and tool router."""

    def __init__(
        self,
        *,
        cloud_catalog: SkillCatalog | None = None,
        executor_catalog: ExecutorSkillCatalog | None = None,
        executor_skill_catalog: SkillCatalog | None = None,
        cloud_state: CloudSkillState | None = None,
        discovery_v2: bool = False,
        selected_plugins: SelectedPluginSnapshot | None = None,
        aliases: SkillCatalogAliases | None = None,
    ) -> None:
        self.discovery_v2 = bool(discovery_v2)
        self.executor_catalog = executor_catalog
        self.cloud_state = cloud_state
        self._executor_read_snapshot: tuple[SkillAuthority, str, str, str, tuple[tuple[str, str], ...] | None] | None = None

        cloud = deepcopy(cloud_catalog) if cloud_catalog is not None else None
        executor = (
            deepcopy(executor_skill_catalog)
            if executor_skill_catalog is not None
            else catalog_from_executor(executor_catalog)
        )
        if self.discovery_v2 and selected_plugins is not None:
            apply_plugin_denials(executor, selected_plugins)
            if cloud is not None:
                apply_plugin_denials(cloud, selected_plugins)

        self._cloud_warnings = list(cloud.warnings) if cloud is not None else []
        self._executor_warnings = list(executor.warnings)

        if self.discovery_v2:
            merged = merge_catalogs(cloud, executor)
        else:
            merged = deepcopy(cloud) if cloud is not None else SkillCatalog()
            merged.is_partial = merged.is_partial or executor.is_partial
            merged.entries.extend(executor.entries)
            merged.warnings.extend(executor.warnings)

        retained_entries: list[SkillCatalogEntry] = []
        for entry in merged.entries:
            if not entry.enabled:
                continue
            entry.sources = [src for src in entry.sources if src.enabled]
            retained_entries.append(entry)
        merged.entries = retained_entries
        self.merged = merged

        alias_store = aliases if aliases is not None else SkillCatalogAliases()
        for entry in self.merged.entries:
            for source in entry.source_locations():
                if source.enabled and source.prompt_visible and source.alias_root:
                    alias_store.extend(source.authority.kind, (source.alias_root,))
        self.aliases = alias_store.clone()

    @property
    def has_any_authority(self) -> bool:
        return (
            self.executor_catalog is not None
            or self.cloud_state is not None
            or bool(self.merged.entries)
            or bool(self._cloud_warnings)
            or bool(self._executor_warnings)
        )

    def select_from_catalog(self, authority_kind: str) -> SkillCatalog:
        entries = [
            entry
            for entry in self.merged.entries
            if entry.authority.kind == authority_kind
        ]
        warnings = (
            list(self._cloud_warnings)
            if authority_kind == "cloud"
            else list(self._executor_warnings)
        )
        return SkillCatalog(
            entries=entries,
            warnings=warnings,
            is_partial=self.merged.is_partial,
        )

    def matching_packages(
        self,
        locator: str,
    ) -> list[tuple[SkillCatalogEntry, SkillSourceLocation]]:
        """Resolve locator: exact package -> source-scoped alias -> unique visible name."""
        def _match_package(
            resolved: str,
            expected_kind: SkillSourceKind | None,
        ) -> list[tuple[SkillCatalogEntry, SkillSourceLocation]]:
            found: list[tuple[SkillCatalogEntry, SkillSourceLocation]] = []
            for entry in self.merged.entries:
                for source in entry.source_locations():
                    if source.package != resolved:
                        continue
                    if expected_kind is not None and source.authority.kind != expected_kind:
                        continue
                    if source.authority.to_tool_authority() is None:
                        continue
                    found.append((entry, source))
                    break
            return found

        exact = _match_package(locator, None)
        if exact or locator.startswith("skill://"):
            return exact

        alias_kind = parse_alias_source(locator)
        if alias_kind is not None:
            resolved = self.aliases.resolve(locator)
            if resolved is None:
                return []
            resolved_kind, resolved_pkg = resolved
            return _match_package(resolved_pkg, resolved_kind)

        named: list[tuple[SkillCatalogEntry, SkillSourceLocation]] = []
        for entry in self.merged.entries:
            if not entry.is_model_visible():
                continue
            if entry.name != locator and utf8_prefix(entry.name, MAX_SKILL_NAME_BYTES) != locator:
                continue
            for source in entry.source_locations():
                if source.authority.to_tool_authority() is not None:
                    named.append((entry, source))
                    break

        if len(named) > 1:
            first_source = named[0][1]
            if any(
                src.authority != first_source.authority or src.package != first_source.package
                for _, src in named[1:]
            ):
                raise ValueError(
                    "skill name is ambiguous; use skills.list and pass the package for the intended skill"
                )
        return named

    def list_page(
        self,
        *,
        authority_kind: str,
        cursor: str | None = None,
        response_byte_budget: int = MAX_SKILL_RESPONSE_BYTES,
    ) -> tuple[dict[str, Any], str]:
        if authority_kind not in {"cloud", "executor"}:
            raise ValueError("skills.list authority.kind must be 'cloud' or 'executor'")
        catalog = self.select_from_catalog(authority_kind)
        omitted_oversized = False
        canonical_skills: list[dict[str, Any]] = []
        for entry in catalog.entries:
            if not entry.is_model_visible():
                continue
            tool_auth = entry.authority.to_tool_authority()
            if tool_auth is None:
                omitted_oversized = True
                continue
            if not all(
                is_bounded_handle(v)
                for v in (entry.authority.id, entry.package, entry.main_resource)
            ):
                omitted_oversized = True
                continue
            canonical_skills.append(
                {
                    "authority": tool_auth,
                    "package": entry.package,
                    "name": utf8_prefix(entry.name, MAX_SKILL_NAME_BYTES),
                    "description": truncate_description(entry.description),
                    "main_resource": entry.main_resource,
                }
            )

        fingerprint = _fingerprint(canonical_skills)
        previous_budget: int | None = None
        canonical_cursor = cursor
        if cursor is not None and cursor.count(":") == 2:
            canonical_cursor, raw_budget = cursor.rsplit(":", 1)
            if not raw_budget.isdigit():
                raise ValueError("skills.list cursor is invalid")
            previous_budget = int(raw_budget)

        start = _parse_pagination_cursor(canonical_cursor, fingerprint, "skills.list")
        if start > len(canonical_skills):
            raise ValueError("skills.list cursor is invalid")

        def cursor_at(offset: int) -> str:
            return f"{fingerprint}:{offset}:{response_byte_budget}"

        retained: list[tuple[int, dict[str, Any]]] = []
        for index in range(len(canonical_skills) - 1, start - 1, -1):
            skill = canonical_skills[index]
            probe = {
                "skills": [skill],
                "warnings": [],
                "next_cursor": cursor_at(index + 1) if retained else None,
            }
            if _serialized_len(probe) <= response_byte_budget:
                retained.append((index, skill))
            else:
                omitted_oversized = True
        retained.reverse()

        provider_warnings = (
            [utf8_prefix(w, MAX_WARNING_BYTES) for w in catalog.warnings[:MAX_WARNING_COUNT]]
            if cursor is None
            else []
        )
        omission_warning = (
            OVERSIZED_ENTRY_WARNING
            if omitted_oversized and previous_budget != response_byte_budget
            else None
        )

        end = min(MAX_SKILLS_PER_PAGE, len(retained))
        while True:
            warnings_out = [
                *provider_warnings,
                *([omission_warning] if omission_warning is not None else []),
            ]
            next_cursor = (
                cursor_at(retained[end - 1][0] + 1)
                if end < len(retained) and end > 0
                else None
            )
            response = {
                "skills": [skill for _, skill in retained[:end]],
                "warnings": warnings_out,
                "next_cursor": next_cursor,
            }
            if _serialized_len(response) <= response_byte_budget:
                return response, authority_kind
            if end > 1:
                end -= 1
            elif len(provider_warnings) > 1:
                provider_warnings.pop()
            elif warnings_out:
                response["skills"] = []
                response["next_cursor"] = cursor_at(start)
                if _serialized_len(response) <= response_byte_budget:
                    return response, authority_kind
                if omission_warning is not None and provider_warnings:
                    response["warnings"] = list(provider_warnings)
                    response["next_cursor"] = f"{fingerprint}:{start}"
                    if _serialized_len(response) <= response_byte_budget:
                        return response, authority_kind
                raise ValueError("skills.list response budget leaves no room for discovery warnings")
            else:
                raise ValueError("skill metadata is too large to list")

    async def read_page(
        self,
        package: str,
        resource: str | None = None,
        *,
        source: Mapping[str, Any] | None = None,
        cursor: str | None = None,
        response_byte_budget: int = MAX_SKILL_RESPONSE_BYTES,
    ) -> tuple[dict[str, Any], str]:
        validate_handle("package", package)
        if resource is not None:
            validate_handle("resource", resource)
        source_filter = _validate_installation_source(source) if self.discovery_v2 else None

        matches = self.matching_packages(package)
        selected: tuple[SkillCatalogEntry, SkillSourceLocation, str] | None = None
        for entry, matched_source in matches:
            candidates = (
                [matched_source]
                if source_filter is None
                else [
                    cand
                    for cand in [matched_source, *entry.source_locations()]
                    if _source_matches_filter(cand, source_filter)
                ]
            )
            for candidate in candidates:
                tool_auth = candidate.authority.to_tool_authority()
                if tool_auth is not None:
                    selected = (entry, candidate, tool_auth["kind"])
                    break
            if selected is not None:
                break

        if selected is None:
            if source_filter is not None:
                raise ValueError("skill package is not available from the requested source")
            raise ValueError("skill package is not available")

        skill_entry, selected_source, output_authority = selected
        target_package = selected_source.package
        requested_resource = resource or selected_source.main_resource

        def _cursor_fingerprint(contents_text: str) -> str:
            if self.discovery_v2:
                return _fingerprint([source_filter, target_package, contents_text])
            return _fingerprint(contents_text)

        contents: str | None = None
        actual_resource = requested_resource

        if output_authority == "cloud":
            if self.cloud_state is None:
                raise SkillProviderError("cloud skills are disabled")
            if requested_resource != selected_source.main_resource:
                if relative_resource_path(target_package, requested_resource) is None:
                    raise ValueError("cloud skill resource does not match its package")
            read_result = await self.cloud_state.read_cloud_skill(
                authority=selected_source.authority,
                package=target_package,
                resource=requested_resource,
            )
            if read_result.resource != requested_resource:
                raise ValueError("skill provider returned a different resource")
            actual_resource = read_result.resource
            contents = read_result.contents
        else:
            if self.executor_catalog is None:
                raise ValueError("skill package is not available")
            # Reuse executor snapshot for continuations on the same resource & access scope.
            source_filter_key = (
                tuple(sorted((str(k), str(v)) for k, v in source_filter.items()))
                if source_filter is not None
                else None
            )
            if cursor is not None and self._executor_read_snapshot is not None and selected_source.enabled:
                snap_auth, snap_pkg, snap_res, snap_contents, snap_filter = self._executor_read_snapshot
                if (
                    snap_auth == selected_source.authority
                    and snap_pkg == target_package
                    and snap_res == requested_resource
                    and snap_filter == source_filter_key
                ):
                    try:
                        _parse_pagination_cursor(
                            cursor,
                            _cursor_fingerprint(snap_contents),
                            "skills.read",
                        )
                        contents = snap_contents
                        actual_resource = snap_res
                    except ValueError:
                        contents = None
            if contents is None:
                _, actual_resource, contents = await self.executor_catalog.read(
                    target_package,
                    requested_resource,
                )

        fp = _cursor_fingerprint(contents)
        start = _parse_pagination_cursor(cursor, fp, "skills.read")
        encoded = contents.encode("utf-8")
        if start > len(encoded) or not _utf8_char_boundary(encoded, start):
            raise ValueError("skills.read cursor is invalid")

        if self.discovery_v2:
            installations: list[dict[str, str]] = []
            installations_truncated = False
            installation_bytes = 2
            installation_budget = min(
                MAX_INSTALLATION_METADATA_BYTES, response_byte_budget // 4
            )
            for cand in [selected_source, *skill_entry.source_locations()]:
                loc = cand.to_installation_location()
                if loc is None or loc in installations:
                    continue
                size = _serialized_len(loc) + (1 if installations else 0)
                if installation_bytes + size > installation_budget:
                    installations_truncated = True
                    continue
                installation_bytes += size
                installations.append(loc)
            for match_entry, _ in matches:
                for cand in match_entry.source_locations():
                    loc = cand.to_installation_location()
                    if loc is not None and loc not in installations:
                        installations_truncated = True
                        break
            metadata: dict[str, Any] = {"installations": installations}
            if installations_truncated:
                metadata["installations_truncated"] = True
        else:
            metadata = {}
            if output_authority == "executor" and selected_source.skill_root:
                metadata["skill_root"] = selected_source.skill_root

        def _make_response(end_byte: int, next_cursor: str | None) -> dict[str, Any]:
            return {
                "resource": actual_resource,
                "contents": encoded[start:end_byte].decode("utf-8"),
                **metadata,
                "next_cursor": next_cursor,
            }

        complete = _make_response(len(encoded), None)
        if _serialized_len(complete) <= response_byte_budget:
            response = complete
        else:
            lower = start
            upper = len(encoded)
            best: dict[str, Any] | None = None
            while lower < upper:
                mid = (lower + upper) // 2 + 1
                end_byte = _ceil_utf8_boundary(encoded, mid)
                candidate_resp = _make_response(end_byte, f"{fp}:{end_byte}")
                if _serialized_len(candidate_resp) <= response_byte_budget:
                    lower = end_byte
                    best = candidate_resp
                else:
                    # Floor to valid UTF-8 boundary strictly below `mid` so multibyte
                    # characters can never trap `(lower + upper) // 2 + 1` in a loop
                    # (1:1 with Codex `skills/tools/read.rs:503`).
                    upper = _floor_utf8_boundary(encoded, mid - 1)
            if best is None:
                raise ValueError("skills.read response budget leaves no room for contents")
            response = best

        if (
            output_authority == "executor"
            and response.get("next_cursor") is not None
            and len(encoded) <= MAX_SKILL_RESOURCE_CONTENT_BYTES
        ):
            source_filter_key = (
                tuple(sorted((str(k), str(v)) for k, v in source_filter.items()))
                if source_filter is not None
                else None
            )
            self._executor_read_snapshot = (
                selected_source.authority,
                target_package,
                actual_resource,
                contents,
                source_filter_key,
            )

        response_authority = output_authority
        if self.discovery_v2 and any(
            "package" in loc and "resource" in loc
            for loc in response.get("installations", ())
        ):
            response_authority = "cloud"
        return response, response_authority

    def installations_page(
        self,
        package: str,
        *,
        source: Mapping[str, Any] | None = None,
        cursor: str | None = None,
        response_byte_budget: int = MAX_INSTALLATIONS_RESPONSE_BYTES,
    ) -> tuple[dict[str, Any], str]:
        validate_handle("package", package)
        source_filter = _validate_installation_source(source)
        matches = self.matching_packages(package)
        if not matches:
            raise ValueError("skill package is not available")
        first_entry = matches[0][0]
        installations: list[dict[str, str]] = []
        for entry, matched_source in matches:
            for cand in [matched_source, *entry.source_locations()]:
                if not _source_matches_filter(cand, source_filter):
                    continue
                loc = cand.to_installation_location()
                if loc is not None and loc not in installations:
                    installations.append(loc)

        fingerprint = _fingerprint([first_entry.package, source_filter, installations])
        start = _parse_pagination_cursor(cursor, fingerprint, "skills.installations")
        if start > len(installations):
            raise ValueError("skills.installations cursor is invalid")

        def cursor_at(offset: int) -> str:
            return f"{fingerprint}:{offset}"

        response: dict[str, Any] = {"installations": [], "next_cursor": None}
        total = len(installations)
        for index in range(start, total):
            response["installations"].append(installations[index])
            response["next_cursor"] = cursor_at(index + 1) if index + 1 < total else None
            if _serialized_len(response) > response_byte_budget:
                response["installations"].pop()
                response["next_cursor"] = cursor_at(index)
                break

        if (start < total and not response["installations"]) or (
            _serialized_len(response) > response_byte_budget
        ):
            raise ValueError(
                "skills.installations response budget leaves no room for an installation"
            )

        response_authority = (
            "cloud"
            if any(
                "package" in loc and "resource" in loc
                for loc in response["installations"]
            )
            else "executor"
        )
        return response, response_authority
