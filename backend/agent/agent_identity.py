"""Stable identities for runs and subagents.

The runtime historically keyed coordination by a mutable ``subagent_id``.
That is convenient for a UI but insufficient after restart, retries, or late
mailbox delivery.  ``AgentPath`` gives every run an immutable, human-readable
path while ``MailboxEpoch`` lets callers reject messages from an older
incarnation of the same logical agent.
"""

from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Any, Mapping

AGENT_PATH_ROOT = "/root"
AGENT_PATH_MORPHEUS = "/morpheus"
_VALID_AGENT_NAME_RE = re.compile(r"^[a-z0-9_]+$")


def validate_agent_name(name: str) -> str:
    """Validate one Codex agent name segment (`[a-z0-9_]+`, non-empty, not reserved `root`)."""
    if not isinstance(name, str) or not name:
        raise ValueError("agent name must be a non-empty string")
    if name in {"root", ".", ".."} or "/" in name or "\\" in name:
        raise ValueError(f"invalid reserved agent name: {name!r}")
    if not _VALID_AGENT_NAME_RE.fullmatch(name):
        raise ValueError(f"agent name must match [a-z0-9_]+: {name!r}")
    return name


def validate_absolute_agent_path(value: str) -> str:
    """Validate a Codex absolute agent path (`/root`, `/root/<name>...`, or `/morpheus`)."""
    if not isinstance(value, str) or not value:
        raise ValueError("invalid absolute agent path")
    if value == AGENT_PATH_MORPHEUS or value == AGENT_PATH_ROOT:
        return value
    if not value.startswith("/root/") or value.endswith("/"):
        raise ValueError("invalid absolute agent path")
    raw_segments = value[len("/root/"):].split("/")
    if not raw_segments:
        raise ValueError("invalid absolute agent path")
    for seg in raw_segments:
        validate_agent_name(seg)
    return value


def coordination_agent_id(metadata: Mapping[str, Any]) -> str:
    """Stable child identity; root coordination remains query-run scoped."""
    return str(metadata.get("agent_id") or metadata.get("run_id") or metadata.get("task_id") or "").strip()


@dataclass(frozen=True)
class AgentPath:
    segments: tuple[str, ...]

    @classmethod
    def main(cls, run_id: str) -> "AgentPath":
        return cls((str(run_id or "main").strip() or "main",))

    def child(self, subagent_id: str, *, strict_name: bool = False) -> "AgentPath":
        value = str(subagent_id or "").strip()
        if not value:
            raise ValueError("subagent_id is required for an AgentPath child")
        if value in {".", "..", "root"} or any(character in value for character in "/\\"):
            raise ValueError("AgentPath child must be one canonical path segment")
        if any(ord(character) < 32 for character in value):
            raise ValueError("AgentPath child cannot contain control characters")
        if strict_name:
            validate_agent_name(value)
        return AgentPath((*self.segments, value))

    def resolve(self, reference: str) -> "AgentPath":
        """Resolve an absolute or relative Codex agent path reference."""
        ref = str(reference or "")
        if not ref:
            raise ValueError("agent path reference must be non-empty")
        if ref.startswith("/"):
            return AgentPath.parse(validate_absolute_agent_path(ref))
        parts = ref.split("/")
        if any(not part for part in parts):
            raise ValueError(f"invalid relative agent path: {ref!r}")
        cur = self
        for part in parts:
            cur = cur.child(validate_agent_name(part), strict_name=True)
        return cur

    @property
    def value(self) -> str:
        return "/".join(self.segments)

    @property
    def logical_name(self) -> str:
        """Source's absolute agent name within one rollout session.

        The first coordination segment owns a root run incarnation; child
        segments are the actual registered task names. Service state uses
        the logical tree, while coordination retains its run/epoch identity.
        """
        if self.segments == ("morpheus",):
            return AGENT_PATH_MORPHEUS
        return "/".join(("", "root", *self.segments[1:]))

    @classmethod
    def parse(cls, value: str) -> "AgentPath":
        raw = str(value or "")
        if not raw:
            return cls(("main",))
        if raw.startswith("/"):
            validated = validate_absolute_agent_path(raw)
            if validated == AGENT_PATH_MORPHEUS:
                return cls(("morpheus",))
            return cls(tuple(validated.lstrip("/").split("/")))
        parts = raw.split("/")
        if any(
            not part
            or part in {".", ".."}
            or "\\" in part
            or any(ord(ch) < 32 for ch in part)
            for part in parts
        ):
            raise ValueError(f"invalid agent path: {raw!r}")
        if any(part == "root" for part in parts[1:]):
            raise ValueError(f"reserved 'root' segment in agent path: {raw!r}")
        return cls(tuple(parts))


@dataclass(frozen=True)
class MailboxEpoch:
    value: int = 0

    def next(self) -> "MailboxEpoch":
        return MailboxEpoch(max(0, int(self.value)) + 1)
