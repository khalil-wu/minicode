"""Canonical immutable tool request shared by permission and execution."""

from __future__ import annotations

import hashlib
import json
from copy import deepcopy
from dataclasses import dataclass, field, replace
from types import MappingProxyType
from typing import Any, Mapping

from backend.llm.base import ToolCallEvent


def canonical_tool_request_digest(tool_name: str, args: Mapping[str, Any]) -> str:
    """Return the stable provider-neutral identity of an executable request.

    The digest intentionally excludes the provider call id.  A retry may get a
    new transport id while still representing the same user-authorized tool
    request.  Internal execution-only fields (for example expected hashes)
    must be added to a detached execution copy and therefore never enter this
    identity.
    """
    payload = {
        "tool_name": str(tool_name or "").strip(),
        "arguments": _canonical_json_value(args),
    }
    canonical = json.dumps(
        payload,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
        default=str,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _canonical_json_value(value: Any) -> Any:
    """Normalize JSON-shaped values without retaining caller-owned objects."""

    if isinstance(value, Mapping):
        return {
            str(key): _canonical_json_value(item)
            for key, item in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [_canonical_json_value(item) for item in value]
    if isinstance(value, set):
        return sorted(
            (_canonical_json_value(item) for item in value),
            key=lambda item: json.dumps(
                item,
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
                default=str,
            ),
        )
    return value


def _freeze_value(value: Any) -> Any:
    if isinstance(value, Mapping):
        return MappingProxyType(
            {str(key): _freeze_value(item) for key, item in value.items()}
        )
    if isinstance(value, list):
        return tuple(_freeze_value(item) for item in value)
    if isinstance(value, tuple):
        return tuple(_freeze_value(item) for item in value)
    if isinstance(value, set):
        return frozenset(_freeze_value(item) for item in value)
    return deepcopy(value)


def _thaw_value(value: Any) -> Any:
    if isinstance(value, Mapping):
        return {str(key): _thaw_value(item) for key, item in value.items()}
    if isinstance(value, (tuple, list)):
        return [_thaw_value(item) for item in value]
    if isinstance(value, (frozenset, set)):
        return {_thaw_value(item) for item in value}
    return deepcopy(value)


@dataclass(frozen=True, slots=True)
class FinalExecutableToolRequest:
    tool_call_id: str
    tool_name: str
    arguments: Mapping[str, Any]
    digest: str
    policy_identity: str = ""
    arguments_digest: str = ""
    exec_policy: Any | None = None
    environment_identity: Mapping[str, Any] | None = None
    tool_revision: str = ""
    prepared_tool: Any | None = field(default=None, repr=False, compare=False)

    @classmethod
    def freeze(
        cls,
        tc: ToolCallEvent,
        *,
        policy_identity: str = "",
        environment_identity: Mapping[str, Any] | None = None,
        tool_revision: str = "",
    ) -> "FinalExecutableToolRequest":
        arguments = _freeze_value(dict(tc.arguments or {}))
        arguments_digest = canonical_tool_request_digest(policy_identity or tc.name, _thaw_value(arguments))
        environment = _freeze_value(environment_identity) if environment_identity is not None else None
        clean_revision = str(tool_revision or "").strip()
        if environment is not None or clean_revision:
            digest_payload: dict[str, Any] = {"arguments": _thaw_value(arguments)}
            if environment is not None:
                digest_payload["environment"] = _thaw_value(environment)
            if clean_revision:
                digest_payload["tool_revision"] = clean_revision
            digest = canonical_tool_request_digest(policy_identity or tc.name, digest_payload)
        else:
            digest = arguments_digest
        return cls(
            tool_call_id=str(tc.id or "").strip(),
            tool_name=str(tc.name or "").strip(),
            arguments=arguments,
            digest=digest,
            policy_identity=policy_identity or str(tc.name or "").strip(),
            arguments_digest=arguments_digest,
            environment_identity=environment,
            tool_revision=clean_revision,
        )

    def with_exec_policy(self, decision: Any) -> "FinalExecutableToolRequest":
        return replace(self, digest=decision.command.execution_digest, exec_policy=decision)

    def matches_arguments(self, arguments: Mapping[str, Any]) -> bool:
        return canonical_tool_request_digest(self.policy_identity, arguments) == (self.arguments_digest or self.digest)

    def apply(self, tc: ToolCallEvent) -> None:
        """Replace mutable event arguments with a detached canonical copy."""

        tc.arguments = _thaw_value(self.arguments)

    def argument_values(self) -> dict[str, Any]:
        return _thaw_value(self.arguments)


def executable_tool_for_call(tc, registry):
    request = getattr(tc, "_final_tool_request", None)
    if isinstance(request, FinalExecutableToolRequest) and request.prepared_tool is not None:
        return request.prepared_tool
    return registry.get_tool(tc.name) if registry is not None else None
