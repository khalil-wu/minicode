"""Source Cloud & Executor Skill namespace; locators retain their captured authority."""
from __future__ import annotations

import json
import math
from typing import Any

from backend.environments import ExecutorError
from backend.permissions.context import ToolExecutionContext
from backend.skills.cloud_catalog import (
    MAX_INSTALLATIONS_RESPONSE_BYTES,
    SkillProviderError,
    UnifiedSkillCatalog,
)
from backend.skills.environment_catalog import ExecutorSkillCatalog
from backend.tools.base import BaseTool, ToolResult, ToolSchema, TOOL_SIDE_EFFECT_NONE


def _response_budget(context: ToolExecutionContext | None, *, cap: int = 512 * 1024) -> int:
    if context is not None and context.source_for_call(context.tool_call_id).kind == "code_mode":
        return cap
    issuing = context.model_execution if context is not None else None
    info = issuing.model_info if issuing is not None else None
    policy = (info.truncation_policy if info is not None else None) or {"mode": "bytes", "limit": 10000}
    return min(cap, math.ceil(policy["limit"] * 1.2) * (4 if policy["mode"] == "tokens" else 1))


_V2_SOURCE_SCHEMA: dict[str, Any] = {
    "type": ["object", "null"],
    "oneOf": [
        {
            "type": "object",
            "properties": {"kind": {"const": "cloud", "type": "string"}},
            "required": ["kind"],
            "additionalProperties": False,
        },
        {
            "type": "object",
            "properties": {
                "kind": {"const": "executor", "type": "string"},
                "environment_id": {"type": "string"},
            },
            "required": ["kind", "environment_id"],
            "additionalProperties": False,
        },
    ],
}

_INSTALLATION_LOCATION_SCHEMA: dict[str, Any] = {
    "type": "object",
    "oneOf": [
        {
            "type": "object",
            "properties": {
                "package": {"type": "string"},
                "resource": {"type": "string"},
            },
            "required": ["package", "resource"],
            "additionalProperties": False,
        },
        {
            "type": "object",
            "properties": {
                "environment_id": {"type": "string"},
                "skill_root": {"type": "string"},
            },
            "required": ["environment_id", "skill_root"],
            "additionalProperties": False,
        },
    ],
}


class _SkillTool(BaseTool):
    read_only = True
    side_effect_kind = TOOL_SIDE_EFFECT_NONE
    max_result_chars = None
    activity_kind = "genericTool"

    def __init__(
        self,
        catalog: ExecutorSkillCatalog | UnifiedSkillCatalog,
        *,
        router: UnifiedSkillCatalog | None = None,
    ) -> None:
        if isinstance(catalog, UnifiedSkillCatalog):
            self._router: UnifiedSkillCatalog | None = catalog
            self.catalog = catalog.executor_catalog if catalog.executor_catalog is not None else catalog
        else:
            self.catalog = catalog
            self._router = router

    def _supports_cloud_authority(self) -> bool:
        if self._router is None:
            return False
        if self._router.cloud_state is not None and self._router.cloud_state.cloud_skill_enabled:
            return True
        if any(entry.authority.kind == "cloud" for entry in self._router.merged.entries):
            return True
        return bool(self._router._cloud_warnings)

    def _is_v2(self) -> bool:
        return bool(self._router is not None and self._router.discovery_v2)

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters=self.parameters,
            namespace="skills",
            namespace_tool_name=self.action,
            namespace_description="Skills",
            output_schema=self.output_schema,
        )

    @staticmethod
    def output(value: dict, *, external_context: bool = False) -> ToolResult:
        body = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        return ToolResult(
            body,
            native_tool_output=body,
            runtime_metadata={"code_mode_result": value},
            external_context=bool(external_context),
        )

    @staticmethod
    def error(error: Exception) -> ToolResult:
        text = str(error)
        return ToolResult(text, is_error=True, native_tool_output=text, external_context=False)


class ListSkillsTool(_SkillTool):
    name = "skills__list"
    action = "list"
    display_label = "List skills"
    description = "List skills owned by the requested authority. Returns each skill's authority, package, and main_resource. Pass the package to skills.read, and pass next_cursor back as cursor to continue."
    parameters = {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "authority": {
                "type": "object",
                "properties": {"kind": {"const": "executor", "type": "string"}},
                "required": ["kind"],
                "additionalProperties": False,
            },
            "cursor": {"type": ["string", "null"]},
        },
        "required": ["authority"],
    }
    output_schema = {
        "type": "object",
        "properties": {
            "skills": {"type": "array", "items": {"type": "object"}},
            "warnings": {"type": "array", "items": {"type": "string"}},
            "next_cursor": {"type": ["string", "null"]},
        },
        "required": ["skills", "warnings", "next_cursor"],
        "additionalProperties": False,
    }

    def get_schema(self) -> ToolSchema:
        if self._supports_cloud_authority():
            kind_schema: dict[str, Any] = {"enum": ["cloud", "executor"], "type": "string"}
        else:
            kind_schema = {"const": "executor", "type": "string"}
        params = {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "authority": {
                    "type": "object",
                    "properties": {"kind": kind_schema},
                    "required": ["kind"],
                    "additionalProperties": False,
                },
                "cursor": {"type": ["string", "null"]},
            },
            "required": ["authority"],
        }
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters=params,
            namespace="skills",
            namespace_tool_name=self.action,
            namespace_description="Skills",
            output_schema=self.output_schema,
        )

    async def execute(self, args: dict[str, Any], *, context: ToolExecutionContext | None = None) -> ToolResult:
        try:
            if set(args) - {"authority", "cursor"}:
                raise ValueError("skills.list received unexpected arguments")
            authority = args["authority"]
            if not isinstance(authority, dict) or set(authority.keys()) != {"kind"}:
                raise ValueError("skills.list requires authority with only 'kind'")
            kind = authority.get("kind")
            if self._router is not None:
                if kind == "cloud" and not self._supports_cloud_authority():
                    raise ValueError("cloud skills are not available")
                if kind not in {"cloud", "executor"}:
                    raise ValueError("skills.list requires cloud or executor authority")
                payload, output_authority = self._router.list_page(
                    authority_kind=kind,
                    cursor=args.get("cursor"),
                    response_byte_budget=_response_budget(context),
                )
                return self.output(payload, external_context=(output_authority == "cloud"))
            if kind != "executor":
                raise ValueError("skills.list requires executor authority")
            return self.output(
                self.catalog.list_page(
                    cursor=args.get("cursor"),
                    response_byte_budget=_response_budget(context),
                ),
                external_context=False,
            )
        except (KeyError, SkillProviderError, ValueError) as error:
            return self.error(error)


class ReadSkillTool(_SkillTool):
    name = "skills__read"
    action = "read"
    display_label = "Read skill"
    description = "Read one page from a skill. Pass its provided package directly; root aliases are resolved automatically. Omit resource to read SKILL.md; to read another file, use the same package and pass the file's complete skill:// identifier as resource. For executor-backed skills, skill_root is the skill's absolute directory in the executor filesystem and can be used to locate bundled scripts. If the package is not provided, use skills.list to find it. Pass next_cursor back as cursor to continue the same snapshot while it is cached; omit cursor to read again."
    parameters = {
        "type": "object",
        "properties": {
            "package": {"type": "string"},
            "resource": {"type": ["string", "null"]},
            "cursor": {"type": ["string", "null"]},
        },
        "required": ["package"],
    }
    output_schema = {
        "type": "object",
        "properties": {
            "resource": {"type": "string"},
            "contents": {"type": "string"},
            "skill_root": {"type": "string"},
            "next_cursor": {"type": ["string", "null"]},
        },
        "required": ["resource", "contents", "next_cursor"],
        "additionalProperties": False,
    }

    def get_schema(self) -> ToolSchema:
        if not self._is_v2():
            return super().get_schema()
        params = {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "package": {"type": "string"},
                "resource": {"type": ["string", "null"]},
                "source": _V2_SOURCE_SCHEMA,
                "cursor": {"type": ["string", "null"]},
            },
            "required": ["package"],
        }
        out_schema = {
            "type": "object",
            "properties": {
                "resource": {"type": "string"},
                "contents": {"type": "string"},
                "installations": {
                    "type": "array",
                    "items": _INSTALLATION_LOCATION_SCHEMA,
                },
                "installations_truncated": {"type": "boolean"},
                "next_cursor": {"type": ["string", "null"]},
            },
            "required": ["resource", "contents", "installations", "next_cursor"],
            "additionalProperties": False,
        }
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters=params,
            namespace="skills",
            namespace_tool_name=self.action,
            namespace_description="Skills",
            output_schema=out_schema,
        )

    async def execute(self, args: dict[str, Any], *, context: ToolExecutionContext | None = None) -> ToolResult:
        try:
            allowed_keys = {"package", "resource", "cursor"}
            if self._is_v2():
                allowed_keys.add("source")
            if set(args) - allowed_keys:
                raise ValueError("skills.read received unexpected arguments")
            for name in ("package", "resource"):
                value = args.get(name)
                if name == "resource" and value is None:
                    continue
                if (
                    not isinstance(value, str)
                    or not value
                    or len(value.encode("utf-8")) > 2048
                    or any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in value)
                ):
                    raise ValueError(
                        f"{name} must be non-empty, contain no control characters, and be at most 2048 bytes"
                    )
            if self._router is not None:
                payload, output_authority = await self._router.read_page(
                    args["package"],
                    args.get("resource"),
                    source=args.get("source") if self._is_v2() else None,
                    cursor=args.get("cursor"),
                    response_byte_budget=_response_budget(context),
                )
                return self.output(payload, external_context=(output_authority == "cloud"))
            return self.output(
                await self.catalog.read_page(
                    args["package"],
                    args.get("resource"),
                    cursor=args.get("cursor"),
                    response_byte_budget=_response_budget(context),
                ),
                external_context=False,
            )
        except (ExecutorError, OSError, SkillProviderError, ValueError) as error:
            return self.error(error)


class InstallationsSkillTool(_SkillTool):
    name = "skills__installations"
    action = "installations"
    display_label = "List skill installations"
    description = "List enabled installation locations for a skill package across Cloud and executor environments."
    parameters = {
        "type": "object",
        "additionalProperties": False,
        "properties": {
            "package": {"type": "string"},
            "source": _V2_SOURCE_SCHEMA,
            "cursor": {"type": ["string", "null"]},
        },
        "required": ["package"],
    }
    output_schema = {
        "type": "object",
        "properties": {
            "installations": {
                "type": "array",
                "items": _INSTALLATION_LOCATION_SCHEMA,
            },
            "next_cursor": {"type": ["string", "null"]},
        },
        "required": ["installations", "next_cursor"],
        "additionalProperties": False,
    }

    async def execute(self, args: dict[str, Any], *, context: ToolExecutionContext | None = None) -> ToolResult:
        try:
            if set(args) - {"package", "source", "cursor"}:
                raise ValueError("skills.installations received unexpected arguments")
            if self._router is None or not self._is_v2():
                raise ValueError("skills.installations is unavailable")
            payload, output_authority = self._router.installations_page(
                args["package"],
                source=args.get("source"),
                cursor=args.get("cursor"),
                response_byte_budget=_response_budget(context, cap=MAX_INSTALLATIONS_RESPONSE_BYTES),
            )
            return self.output(payload, external_context=(output_authority == "cloud"))
        except (KeyError, SkillProviderError, ValueError) as error:
            return self.error(error)


def bind_skill_tools(registry, skill_manager) -> None:
    for name in ("skills__list", "skills__read", "skills__installations"):
        if registry.get_tool(name) is not None:
            registry.unregister(name)
    unified = getattr(skill_manager, "unified_skill_catalog", None)
    if unified is not None and unified.has_any_authority:
        primary = skill_manager.executor_catalog if skill_manager.executor_catalog is not None else unified
        registry.register(ListSkillsTool(primary, router=unified))
        registry.register(ReadSkillTool(primary, router=unified))
        if unified.discovery_v2:
            registry.register(InstallationsSkillTool(unified))
        return
    if skill_manager.executor_catalog is not None:
        registry.register(ListSkillsTool(skill_manager.executor_catalog))
        registry.register(ReadSkillTool(skill_manager.executor_catalog))
