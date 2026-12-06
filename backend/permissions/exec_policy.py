"""Source policy ownership and trusted-layer loading, independent of WS readers.

This module does not register itself with existing tool callers. Callers must
capture the final argv and issuing model before asking for a requirement, then
execute that exact capture after approval. No string/glob policy interpreter
exists here; all rule decisions and amendments use the actual native engine.
"""
from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping, Sequence
import ast
from copy import deepcopy
from dataclasses import asdict, dataclass, field
import hashlib
import json
import ntpath
import os
from pathlib import Path
import re
import shlex
import sys
import threading
from typing import TYPE_CHECKING, Any, Literal

from backend.async_cleanup import to_thread_cancel_safe
from backend.config_layers import ConfigLayerStack
from backend.config_requirements import ConfigRequirements, ConfigRequirementsError
from backend.permissions.native_execpolicy import (
    SOURCE_COMMIT,
    NativeExecPolicyError,
    NativeExecPolicyProcessError,
    NativeExecPolicyRuntime,
)
from backend.permissions import shell_ast as _shell_ast
from backend.sandbox.policy import PermissionProfile, ResolvedSandboxPolicy, SandboxEnforcement, SandboxPolicy

if TYPE_CHECKING:
    from backend.permissions.environment_command import EnvironmentCommandPolicy
    from backend.permissions.environment_scope import EnvironmentPermissionScope
    from backend.workspace.executor_paths import ExecutorPath
    from backend.agent.final_tool_request import FinalExecutableToolRequest
    from backend.agent.model_execution import ModelExecutionSnapshot
    from backend.permissions.context import PermissionContext


@dataclass(frozen=True, slots=True)
class ExecPolicySource:
    path: str
    contents: str

    def payload(self) -> dict[str, str]:
        return {"path": self.path, "contents": self.contents}


def config_folders(stack: ConfigLayerStack, *, ignore_user_and_project_rules: bool = False) -> tuple[Path, ...]:
    folders = []
    for layer in stack.get_layers():
        source = layer.source
        if ignore_user_and_project_rules and source.kind in {"user", "project"}:
            continue
        if source.kind in {"system", "user"}:
            folders.append(Path(source.file).parent)
        elif source.kind == "project":
            folders.append(Path(source.project_config_folder))
    return tuple(folders)


def collect_policy_sources(folder: Path) -> tuple[ExecPolicySource, ...]:
    # Source ignores an absent optional rules directory; all other IO and UTF-8
    # failures retain their actual error instead of becoming an empty policy.
    try:
        entries = os.scandir(folder / "rules")
    except FileNotFoundError:
        return ()
    with entries:
        paths = sorted(Path(entry.path) for entry in entries
            if Path(entry.name).suffix == ".rules" and entry.is_file(follow_symlinks=False))
    return tuple(ExecPolicySource(str(path), path.read_text(encoding="utf-8")) for path in paths)


def load_trusted_policy_sources(stack: ConfigLayerStack, *, ignore_user_and_project_rules: bool = False) -> tuple[ExecPolicySource, ...]:
    return tuple(source for folder in config_folders(stack, ignore_user_and_project_rules=ignore_user_and_project_rules)
        for source in collect_policy_sources(folder))


@dataclass(frozen=True, slots=True)
class ExecPolicyLoadWarning:
    message: str
    error: NativeExecPolicyError


@dataclass(frozen=True, slots=True)
class FrozenExecCommand:
    tool_request_digest: str
    argv: tuple[str, ...]
    policy_argv: tuple[str, ...]
    cwd: Path | ExecutorPath
    configured_shell: Path | str
    approval_policy_json: str
    profile_kind: str
    managed_profile: bool
    full_disk_write: bool
    denied_reads: bool
    windows_sandbox_level: str
    sandbox_permissions: str
    prefix_rule: tuple[str, ...] | None
    environment_id: str
    shell_mode: str
    execution_digest: str
    policy: SandboxPolicy | EnvironmentCommandPolicy
    additional_permissions_present: bool

    @classmethod
    def capture(cls, request: FinalExecutableToolRequest, *, argv: Sequence[str], policy_argv: Sequence[str], cwd: Path,
        configured_shell: Path, permission: PermissionContext, profile: PermissionProfile,
        resolved_profile: ResolvedSandboxPolicy, windows_sandbox_level: str, sandbox_permissions: str,
        prefix_rule: Sequence[str] | None, environment_id: str, policy: SandboxPolicy,
        additional_permissions_present: bool, shell_mode: str = "normal",
        environment_scope: EnvironmentPermissionScope | None = None) -> FrozenExecCommand:
        approval_policy_json = json.dumps(permission.approval_policy_value(), sort_keys=True, separators=(",", ":"))
        values = {"tool_request_digest": request.arguments_digest or request.digest, "argv": tuple(argv), "policy_argv": tuple(policy_argv),
            "cwd": cwd if environment_scope is not None else Path(cwd),
            "configured_shell": str(configured_shell) if environment_scope is not None else Path(configured_shell), "approval_policy_json": approval_policy_json,
            "profile_kind": profile.file_system.kind.value, "managed_profile": profile.enforcement is SandboxEnforcement.MANAGED,
            "full_disk_write": environment_scope.has_full_disk_write_access() if environment_scope is not None else resolved_profile.full_disk_write,
            "denied_reads": environment_scope.has_denied_read_restrictions() if environment_scope is not None else resolved_profile.has_denied_read_restrictions,
            "windows_sandbox_level": windows_sandbox_level, "sandbox_permissions": sandbox_permissions,
            "prefix_rule": tuple(prefix_rule) if prefix_rule is not None else None,
            "environment_id": environment_id, "shell_mode": shell_mode,
            "additional_permissions_present": additional_permissions_present}
        identity = json.dumps({**values, "request_digest": request.digest,
            "network_policy": policy.network_policy.identity() if environment_scope is not None and policy.network_policy is not None else None,
            "resolved_profile": environment_scope.identity() if environment_scope is not None else asdict(resolved_profile)},
            default=str, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        return cls(**values, policy=policy, execution_digest=hashlib.sha256(identity.encode("utf-8")).hexdigest())

    def native_payload(self) -> dict[str, Any]:
        return {"command": list(self.policy_argv), "configured_shell": str(self.configured_shell), "shell_mode": self.shell_mode,
            "approval_policy": json.loads(self.approval_policy_json),
            "permission_profile": {"managed": self.managed_profile,
                "file_system": {"kind": self.profile_kind, "full_disk_write": self.full_disk_write}},
            "windows_sandbox_level": self.windows_sandbox_level, "sandbox_permissions": self.sandbox_permissions,
            "prefix_rule": list(self.prefix_rule) if self.prefix_rule is not None else None}


@dataclass(frozen=True, slots=True)
class ExecPolicyDecision:
    command: FrozenExecCommand
    kind: Literal["skip", "needs_approval", "needs_human_approval", "forbidden"]
    reason: str | None
    bypass_sandbox: bool
    proposed_amendment: tuple[str, ...] | None
    parsed_commands: tuple[tuple[str, ...], ...]
    evidence_json: str

    @property
    def requires_human_approval(self) -> bool:
        return self.kind == "needs_human_approval"

    def amendment_array(self) -> list[str] | None:
        # Source ExecPolicyAmendment is serde-transparent Array<string>.
        if self.kind == "needs_human_approval":
            return None
        return list(self.proposed_amendment) if self.proposed_amendment is not None else None

    def available_decisions(self) -> list[Any]:
        # protocol/approvals.rs::default_available_decisions for ordinary
        # command and inline additional-permission requests, without network.
        if self.kind == "needs_human_approval":
            return ["approved", "abort"]
        decisions: list[Any] = ["approved"]
        if not self.command.additional_permissions_present and self.proposed_amendment is not None:
            decisions.append({"approved_execpolicy_amendment": {"proposed_execpolicy_amendment": self.amendment_array()}})
        decisions.append("abort")
        return decisions

    def first_attempt_override(self, *, already_approved: bool) -> str:
        # core/tools/sandboxing.rs::sandbox_override_for_first_attempt.
        if self.command.denied_reads:
            return "escalated_sandbox_with_restrictions" if (
                self.command.sandbox_permissions == "require_escalated" and already_approved) else "no_override"
        if self.kind == "skip" and self.bypass_sandbox:
            return "bypass_sandbox_first_attempt"
        return "bypass_sandbox_first_attempt" if self.command.sandbox_permissions == "require_escalated" else "no_override"


class ExecPolicyOwner:
    def __init__(self, *, home: Path, stack: ConfigLayerStack,
        runtime: NativeExecPolicyRuntime | None = None, ignore_user_and_project_rules: bool = False):
        self.home = Path(home)
        self.runtime = runtime if runtime is not None else NativeExecPolicyRuntime()
        self.folders = config_folders(stack, ignore_user_and_project_rules=ignore_user_and_project_rules)
        self.ignore_user_and_project_rules = ignore_user_and_project_rules
        self.allow_login_shell = stack.requirements.value_for("allow_login_shell", stack.effective_config().get("allow_login_shell", True))
        self._requirements_rules = deepcopy(stack.requirements.value_for("rules"))
        self._approved_prefixes: tuple[tuple[str, ...], ...] = ()
        self._state_lock = threading.Lock()
        self._update_lock = threading.Lock()
        self.revision = 0
        self._ignored_inspection_cache: tuple[int, dict[str, Any]] | None = None
        self.load_warning: ExecPolicyLoadWarning | None = None
        # Requirements were compiled before Source loads user files. Validate
        # them separately so a malformed managed rule can never become a user
        # parse warning or be replaced with an empty policy.
        if self._requirements_rules is not None:
            try:
                self._invoke_runtime({"operation": "inspect", "sources": [],
                    "requirements_rules": self._requirements_rules, "ignore_allow_prefix_rules": False})
            except (NativeExecPolicyError, NativeExecPolicyProcessError) as error:
                raise ConfigRequirementsError(f"Invalid execution rules in {stack.requirements.source_for('rules')}: {error}") from error
        self.sources = load_trusted_policy_sources(stack, ignore_user_and_project_rules=ignore_user_and_project_rules)
        try:
            self._current_inspection = self._invoke_runtime(self._inspection_payload())
        except NativeExecPolicyError as error:
            # Source load_exec_policy_with_warning drops the whole malformed
            # user policy while retaining managed requirements and evidence.
            self.load_warning = ExecPolicyLoadWarning(str(error), error)
            self.sources = ()
            self._current_inspection = self._invoke_runtime(self._inspection_payload())

    def _invoke_runtime(self, payload: dict[str, Any]) -> dict[str, Any]:
        if not getattr(self.runtime, "available", True):
            return evaluate_python_fallback(payload)
        result = self.runtime.invoke(payload)
        if isinstance(result, Mapping) and result.get("fallback") is True:
            return evaluate_python_fallback(payload)
        return result

    @property
    def default_policy_path(self) -> Path:
        return self.home / "rules" / "default.rules"

    def _policy_payload(self) -> dict[str, Any]:
        with self._state_lock:
            return {"sources": [source.payload() for source in self.sources],
                "requirements_rules": deepcopy(self._requirements_rules),
                "approved_prefixes": [list(prefix) for prefix in self._approved_prefixes]}

    def _inspection_payload(self) -> dict[str, Any]:
        return {"operation": "inspect", **self._policy_payload(), "ignore_allow_prefix_rules": False}

    @staticmethod
    def _ignore_for_model(model: ModelExecutionSnapshot) -> bool:
        from backend.agent.model_activation import _ignores_prefix_rules
        stack = model.config.config_layer_stack
        return _ignores_prefix_rules(model, stack.requirements if stack is not None else ConfigRequirements())

    def inspect_for_model(self, model: ModelExecutionSnapshot) -> dict[str, Any]:
        if not self._ignore_for_model(model):
            with self._state_lock:
                return deepcopy(self._current_inspection["policy"])
        with self._state_lock:
            cached = self._ignored_inspection_cache
            if cached is not None and cached[0] == self.revision:
                return deepcopy(cached[1])
            rev = self.revision
        policy = self._invoke_runtime({"operation": "inspect", **self._policy_payload(),
            "ignore_allow_prefix_rules": True})["policy"]
        with self._state_lock:
            if self.revision == rev:
                self._ignored_inspection_cache = (rev, deepcopy(policy))
        return policy

    async def ainspect_for_model(self, model: ModelExecutionSnapshot) -> dict[str, Any]:
        return await to_thread_cancel_safe(self.inspect_for_model, model)

    async def acommand_requirement(self, command: FrozenExecCommand, *, model: ModelExecutionSnapshot,
        environment_sources: Sequence[ExecPolicySource] = (),
        environment_requirements: dict[str, Any] | None = None) -> ExecPolicyDecision:
        return await to_thread_cancel_safe(
            self.command_requirement,
            command,
            model=model,
            environment_sources=environment_sources,
            environment_requirements=environment_requirements,
        )

    def command_requirement(self, command: FrozenExecCommand, *, model: ModelExecutionSnapshot,
        environment_sources: Sequence[ExecPolicySource] = (),
        environment_requirements: dict[str, Any] | None = None) -> ExecPolicyDecision:
        payload = self._policy_payload()
        if environment_requirements is not None:
            # Both inputs go through the pinned Source requirements parser.
            # Requirements permit only prompt/forbidden, so model filtering
            # of allow prefixes commutes with this restrictive overlay.
            thread_rules = payload["requirements_rules"]
            payload["requirements_rules"] = {**deepcopy(environment_requirements), "prefix_rules": [
                *(thread_rules["prefix_rules"] if thread_rules is not None else ()),
                *deepcopy(environment_requirements["prefix_rules"])]}
        result = self._invoke_runtime({"operation": "command_requirement", **payload,
            **command.native_payload(), "environment_sources": [source.payload() for source in environment_sources],
            "ignore_allow_prefix_rules": self._ignore_for_model(model)})
        requirement = result["requirement"]
        amendment = requirement.get("proposed_execpolicy_amendment")
        kind = requirement["kind"]
        return ExecPolicyDecision(command=command, kind=kind, reason=requirement.get("reason"),
            bypass_sandbox=requirement.get("bypass_sandbox", False),
            proposed_amendment=(
                None
                if kind == "needs_human_approval"
                else tuple(amendment["command"]) if amendment is not None else None
            ),
            parsed_commands=tuple(tuple(argv) for argv in result["commands"]),
            evidence_json=json.dumps(result, ensure_ascii=False, sort_keys=True))

    def _append_and_update(self, prefix: tuple[str, ...]) -> None:
        with self._update_lock:
            self._invoke_runtime({"operation": "append_allow_prefix", "path": str(self.default_policy_path), "prefix": list(prefix)})
            candidate = self._inspection_payload()
            candidate["approved_prefixes"].append(list(prefix))
            inspection = self._invoke_runtime(candidate)
            with self._state_lock:
                if inspection != self._current_inspection:
                    self._approved_prefixes = (*self._approved_prefixes, prefix)
                    self._current_inspection = inspection
                    self.revision += 1

    async def persist_approved_amendment(self, decision: ExecPolicyDecision) -> None:
        if decision.proposed_amendment is None:
            raise ValueError("This captured execution request has no proposed execpolicy amendment")
        await to_thread_cancel_safe(self._append_and_update, decision.proposed_amendment)

    def _append_network_and_update(self, runtime, *, host: str, protocol: str, action: str) -> None:
        with self._update_lock:
            runtime.append_network_amendment(path=self.default_policy_path, host=host, protocol=protocol, action=action)
            sources = tuple(source for folder in self.folders for source in collect_policy_sources(folder))
            candidate = {**self._inspection_payload(), "sources": [source.payload() for source in sources]}
            inspection = self._invoke_runtime(candidate)
            with self._state_lock:
                if sources != self.sources or inspection != self._current_inspection:
                    self.sources = sources
                    self._current_inspection = inspection
                    self.revision += 1

    async def persist_network_amendment(self, runtime, *, host: str, protocol: str, action: str) -> None:
        await to_thread_cancel_safe(self._append_network_and_update, runtime, host=host, protocol=protocol, action=action)

    async def apply_approved_amendment(self, decision: ExecPolicyDecision,
        warn: Callable[[str], Awaitable[None]]) -> bool:
        # Source session/handlers.rs::exec_approval still notifies this exact
        # approved request when persistence fails; only reuse is unavailable.
        try:
            await self.persist_approved_amendment(decision)
        except (NativeExecPolicyError, NativeExecPolicyProcessError, OSError) as error:
            await warn(f"Failed to apply execpolicy amendment: {error}")
            return False
        return True


# ---------------------------------------------------------------------------
# Python fallback engine (1:1 parity with Codex Rust execpolicy + bash.rs)
# Used when the native minicode-execpolicy binary is unavailable on this host.
# ---------------------------------------------------------------------------

_PROMPT_CONFLICT_REASON = "approval required by policy, but AskForApproval is set to Never"
_REJECT_SANDBOX_APPROVAL_REASON = "approval required by policy, but AskForApproval::Granular.sandbox_approval is false"
_REJECT_RULES_APPROVAL_REASON = "approval required by policy rule, but AskForApproval::Granular.rules is false"

_DECISION_ORDER = {
    "allow": 0,
    "prompt": 1,
    "prompt-user": 2,
    "forbidden": 3,
}

_PLAIN_SHELL_ALLOWED_KINDS = frozenset({
    "program",
    "list",
    "pipeline",
    "command",
    "command_name",
    "word",
    "string",
    "string_content",
    "raw_string",
    "number",
    "concatenation",
})
_PLAIN_SHELL_ALLOWED_PUNCT = frozenset({"&&", "||", ";", "|", '"', "'"})
_PLAIN_SHELL_UNSAFE_CHARS = frozenset("{}*?[]\\~^#$`")
_POSIX_SHELL_NAMES = frozenset({"bash", "sh", "zsh"})
_SHELL_CONTROL_KEYWORDS = frozenset({
    "if", "then", "elif", "else", "fi",
    "for", "select", "while", "until", "do", "done",
    "case", "esac", "in", "function", "coproc", "time", "!",
})


def _normalize_decision(raw: Any, *, allow_prompt_user: bool = True, allow_deny_alias: bool = False) -> str | None:
    text = str(raw or "").strip().lower()
    if text == "allow":
        return "allow"
    if text == "prompt":
        return "prompt"
    if allow_prompt_user and text in {"prompt-user", "prompt_user"}:
        return "prompt-user"
    if text == "forbidden" or (allow_deny_alias and text == "deny"):
        return "forbidden"
    return None


def _normalize_exe_name(token: str) -> str:
    cleaned = str(token or "").strip()
    if not cleaned:
        return ""
    base = ntpath.basename(cleaned.replace("\\", "/"))
    return base or cleaned


def _executable_lookup_key(name: str) -> str:
    cleaned = str(name or "").strip()
    if sys.platform == "win32":
        return cleaned.lower().removesuffix(".exe")
    return cleaned


def _extract_bash_command(command: Sequence[str]) -> tuple[str, str] | None:
    if len(command) != 3:
        return None
    shell, flag, script = str(command[0]), str(command[1]), str(command[2])
    if flag not in {"-c", "-lc"}:
        return None
    exe = _normalize_exe_name(shell).lower().removesuffix(".exe")
    if exe not in _POSIX_SHELL_NAMES:
        return None
    return shell, script


def _node_text(node: Any, source: bytes) -> str:
    return source[node.start_byte:node.end_byte].decode("utf-8", errors="strict")


def _is_literal_word_or_number(node: Any, source: bytes) -> bool:
    if node.type not in {"word", "number"}:
        return False
    if node.named_children:
        return False
    try:
        word = _node_text(node, source)
    except UnicodeDecodeError:
        return False
    return not word.startswith("=") and not any(ch in _PLAIN_SHELL_UNSAFE_CHARS for ch in word)


def _parse_plain_double_quoted(node: Any, source: bytes) -> str | None:
    if node.type != "string":
        return None
    for part in node.named_children:
        if part.type != "string_content":
            return None
    try:
        raw = _node_text(node, source)
    except UnicodeDecodeError:
        return None
    if not (raw.startswith('"') and raw.endswith('"')) or len(raw) < 2:
        return None
    body = raw[1:-1]
    for idx in range(len(body) - 1):
        if body[idx] == "\\" and body[idx + 1] in '$`"\\\n':
            return None
    return body


def _parse_plain_raw_string(node: Any, source: bytes) -> str | None:
    if node.type != "raw_string":
        return None
    try:
        raw = _node_text(node, source)
    except UnicodeDecodeError:
        return None
    if not (raw.startswith("'") and raw.endswith("'")) or len(raw) < 2:
        return None
    return raw[1:-1]


def _parse_plain_command_node(cmd: Any, source: bytes) -> list[str] | None:
    if cmd.type != "command":
        return None
    words: list[str] = []
    for child in cmd.named_children:
        kind = child.type
        if kind == "command_name":
            if not child.named_children:
                return None
            word_node = child.named_children[0]
            if word_node.type != "word" or not _is_literal_word_or_number(word_node, source):
                return None
            words.append(_node_text(word_node, source))
        elif kind in {"word", "number"}:
            if not _is_literal_word_or_number(child, source):
                return None
            words.append(_node_text(child, source))
        elif kind == "string":
            parsed = _parse_plain_double_quoted(child, source)
            if parsed is None:
                return None
            words.append(parsed)
        elif kind == "raw_string":
            parsed = _parse_plain_raw_string(child, source)
            if parsed is None:
                return None
            words.append(parsed)
        elif kind == "concatenation":
            parts: list[str] = []
            for part in child.named_children:
                pkind = part.type
                if pkind in {"word", "number"}:
                    if not _is_literal_word_or_number(part, source):
                        return None
                    parts.append(_node_text(part, source))
                elif pkind == "string":
                    parsed = _parse_plain_double_quoted(part, source)
                    if parsed is None:
                        return None
                    parts.append(parsed)
                elif pkind == "raw_string":
                    parsed = _parse_plain_raw_string(part, source)
                    if parsed is None:
                        return None
                    parts.append(parsed)
                else:
                    return None
            joined = "".join(parts)
            if not joined:
                return None
            words.append(joined)
        else:
            return None
    return words if words else None


def _parse_plain_shell_script_lexical(script: str) -> list[list[str]] | None:
    """Strict fail-closed fallback splitter when tree-sitter-bash is unavailable."""
    if not script or not script.strip():
        return None
    commands: list[list[str]] = []
    current_cmd: list[str] = []
    buf: list[str] = []
    in_word = False
    i = 0
    n = len(script)

    def flush_word() -> None:
        nonlocal in_word
        if in_word:
            current_cmd.append("".join(buf))
            buf.clear()
            in_word = False

    def flush_command() -> bool:
        flush_word()
        if not current_cmd:
            return False
        if current_cmd[0] in _SHELL_CONTROL_KEYWORDS:
            return False
        commands.append(list(current_cmd))
        current_cmd.clear()
        return True

    while i < n:
        ch = script[i]
        if ch in " \t":
            flush_word()
            i += 1
            continue
        if ch in "\r\n":
            # Newlines can separate commands or indicate multi-line constructs; be conservative.
            return None
        if ch == "'":
            end = script.find("'", i + 1)
            if end < 0:
                return None
            buf.append(script[i + 1:end])
            in_word = True
            i = end + 1
            continue
        if ch == '"':
            j = i + 1
            while j < n and script[j] != '"':
                if script[j] in "$`":
                    return None
                if script[j] == "\\" and j + 1 < n and script[j + 1] in '$`"\\\n':
                    return None
                j += 1
            if j >= n:
                return None
            buf.append(script[i + 1:j])
            in_word = True
            i = j + 1
            continue
        if ch == ";":
            if i + 1 < n and script[i + 1] == ";":
                return None
            if not flush_command():
                return None
            i += 1
            # Allow trailing semicolon followed only by spaces.
            if not script[i:].strip():
                break
            continue
        if ch == "&":
            if i + 1 < n and script[i + 1] == "&":
                if not flush_command():
                    return None
                i += 2
                if not script[i:].strip():
                    return None
                continue
            return None
        if ch == "|":
            if i + 1 < n and script[i + 1] == "|":
                if not flush_command():
                    return None
                i += 2
                if not script[i:].strip():
                    return None
                continue
            if not flush_command():
                return None
            i += 1
            if not script[i:].strip():
                return None
            continue
        if ch in "(){}<>" or ch in _PLAIN_SHELL_UNSAFE_CHARS:
            return None
        if not in_word and ch == "=":
            return None
        buf.append(ch)
        in_word = True
        i += 1

    flush_word()
    if current_cmd:
        if current_cmd[0] in _SHELL_CONTROL_KEYWORDS:
            return None
        commands.append(current_cmd)
    return commands if commands else None


def parse_shell_script_into_plain_commands(script: str) -> list[list[str]] | None:
    """1:1 port of Codex bash.rs::parse_shell_script_into_commands."""
    if not script or not script.strip():
        return None
    if _shell_ast.is_available():
        source = script.encode("utf-8", errors="surrogateescape")
        with _shell_ast._parser_lock:
            tree = _shell_ast._get_parser().parse(source)
        root = tree.root_node
        if root.has_error:
            return None
        stack = [root]
        command_nodes: list[Any] = []
        while stack:
            node = stack.pop()
            kind = node.type
            if node.is_named:
                if kind not in _PLAIN_SHELL_ALLOWED_KINDS:
                    return None
                if kind in {"word", "number"} and not _is_literal_word_or_number(node, source):
                    return None
                if kind == "command":
                    command_nodes.append(node)
            else:
                if any(c in "&;|" for c in kind) and kind not in _PLAIN_SHELL_ALLOWED_PUNCT:
                    return None
                if not (kind in _PLAIN_SHELL_ALLOWED_PUNCT or not kind.strip()):
                    return None
            for child in node.children:
                stack.append(child)
        command_nodes.sort(key=lambda n: n.start_byte)
        commands: list[list[str]] = []
        for node in command_nodes:
            parsed = _parse_plain_command_node(node, source)
            if parsed is None:
                return None
            commands.append(parsed)
        return commands if commands else None
    return _parse_plain_shell_script_lexical(script)


def parse_shell_lc_plain_commands(command: Sequence[str]) -> list[list[str]] | None:
    """1:1 port of Codex bash.rs::parse_shell_lc_plain_commands."""
    extracted = _extract_bash_command(command)
    if extracted is None:
        return None
    _, script = extracted
    return parse_shell_script_into_plain_commands(script)


def _extract_literal_commands_from_script(script: str, *, _depth: int = 0) -> list[list[str]]:
    if not script or not script.strip() or _depth > 8:
        return []
    found: list[list[str]] = []
    if _shell_ast.is_available():
        source = script.encode("utf-8", errors="surrogateescape")
        with _shell_ast._parser_lock:
            tree = _shell_ast._get_parser().parse(source)
        root = tree.root_node
        if not root.has_error:
            stack = [root]
            command_nodes: list[Any] = []
            while stack:
                node = stack.pop()
                if node.type == "command":
                    command_nodes.append(node)
                # Always descend into children so command_substitution / process_substitution /
                # quoted $(...) inside command arguments are also extracted.
                for child in node.children:
                    stack.append(child)
            command_nodes.sort(key=lambda n: n.start_byte)
            for node in command_nodes:
                argv = _shell_ast._literal_command(node, source)
                if not argv:
                    continue
                found.append(list(argv))
                inner = _extract_bash_command(argv)
                if inner is not None and inner[1] != _shell_ast.DYNAMIC_WORD:
                    found.extend(_extract_literal_commands_from_script(inner[1], _depth=_depth + 1))
            if found:
                return found
    # Secondary conservative scan when tree-sitter cannot parse (e.g. partial/complex syntax):
    # split on shell separators outside quotes so hidden forbidden/prompt commands are still caught.
    segments = re.split(r"(?:&&|\|\||[;|\n()&`])+", script)
    for seg in segments:
        cleaned = seg.strip()
        if not cleaned:
            continue
        try:
            tokens = shlex.split(cleaned)
        except ValueError:
            tokens = cleaned.split()
        if tokens and tokens[0] not in _SHELL_CONTROL_KEYWORDS:
            found.append(tokens)
    return found


def _extract_literal_subcommands_for_restriction(command: Sequence[str]) -> list[list[str]]:
    """Extract statically visible subcommands from complex shell scripts for fail-closed restriction checks only."""
    extracted = _extract_bash_command(command)
    if extracted is None:
        return []
    _, script = extracted
    return _extract_literal_commands_from_script(script)


def _shell_approval_command(command: Sequence[str], configured_shell: str, shell_mode: str) -> list[str]:
    cmd_list = [str(part) for part in command]
    if not cmd_list:
        return cmd_list
    executable = cmd_list[0]
    exe_path = Path(executable)
    if sys.platform == "win32":
        system_root = os.environ.get("SystemRoot")
        is_system_shell = False
        if system_root:
            sys32 = Path(system_root) / "System32"
            ps_dir = sys32 / "WindowsPowerShell" / "v1.0"
            parent_str = str(exe_path.parent).lower()
            is_system_shell = parent_str in {str(sys32).lower(), str(ps_dir).lower()}
        is_configured = executable.lower() == str(configured_shell or "").lower()
    else:
        is_system_shell = str(exe_path.parent) in {"/bin", "/usr/bin"}
        is_configured = executable == str(configured_shell or "")
    if is_configured or is_system_shell or shell_mode == "zsh_fork":
        return cmd_list
    return [executable]


@dataclass(frozen=True, slots=True)
class _FallbackPatternToken:
    alternatives: tuple[str, ...]

    def matches(self, actual: str, *, position: int, canonical_matching: bool) -> bool:
        if actual in self.alternatives:
            return True
        if canonical_matching:
            actual_cf = actual.casefold()
            if any(actual_cf == alt.casefold() for alt in self.alternatives):
                return True
        if position == 0:
            actual_base = _normalize_exe_name(actual)
            actual_lower = actual_base.lower().removesuffix(".exe")
            for alt in self.alternatives:
                alt_base = _normalize_exe_name(alt)
                if actual_base == alt_base:
                    return True
                if (canonical_matching or sys.platform == "win32") and actual_lower == alt_base.lower().removesuffix(".exe"):
                    return True
        return False

    def render(self) -> str:
        if len(self.alternatives) == 1:
            return self.alternatives[0]
        return f"[{'|'.join(self.alternatives)}]"


@dataclass(frozen=True, slots=True)
class _FallbackPrefixRule:
    first: str
    rest: tuple[_FallbackPatternToken, ...]
    decision: str
    justification: str | None = None
    canonical_matching: bool = False

    def matches_argv(self, argv: Sequence[str], *, allow_basename_fallback: bool = True) -> list[str] | None:
        if not argv or len(argv) < 1 + len(self.rest):
            return None
        first_token = _FallbackPatternToken((self.first,))
        if allow_basename_fallback:
            if not first_token.matches(str(argv[0]), position=0, canonical_matching=self.canonical_matching):
                return None
        else:
            actual_first = str(argv[0])
            if actual_first != self.first and not (self.canonical_matching and actual_first.casefold() == self.first.casefold()):
                return None
        for idx, token in enumerate(self.rest, start=1):
            if not token.matches(str(argv[idx]), position=idx, canonical_matching=self.canonical_matching):
                return None
        return [str(part) for part in argv[: 1 + len(self.rest)]]

    def pattern_tokens(self) -> list[str]:
        return [self.first, *(tok.render() for tok in self.rest)]


@dataclass(frozen=True, slots=True)
class _FallbackRuleMatch:
    is_policy_rule: bool
    decision: str
    matched_prefix: tuple[str, ...]
    justification: str | None = None
    command: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        if self.is_policy_rule:
            return {
                "prefixRuleMatch": {
                    "matchedPrefix": list(self.matched_prefix),
                    "decision": self.decision,
                    "justification": self.justification,
                }
            }
        return {
            "heuristicsRuleMatch": {
                "command": list(self.command),
                "decision": self.decision,
            }
        }


@dataclass(slots=True)
class _FallbackPolicy:
    rules: list[_FallbackPrefixRule] = field(default_factory=list)
    network_rules: list[dict[str, Any]] = field(default_factory=list)
    host_executables: dict[str, list[str]] = field(default_factory=dict)

    def clone_without_allow_prefix_rules(self) -> _FallbackPolicy:
        return _FallbackPolicy(
            rules=[rule for rule in self.rules if rule.decision != "allow"],
            network_rules=list(self.network_rules),
            host_executables={k: list(v) for k, v in self.host_executables.items()},
        )

    def merge_overlay(self, overlay: _FallbackPolicy) -> _FallbackPolicy:
        merged_execs = {k: list(v) for k, v in self.host_executables.items()}
        for k, v in overlay.host_executables.items():
            merged_execs[k] = list(v)
        return _FallbackPolicy(
            rules=[*self.rules, *overlay.rules],
            network_rules=[*self.network_rules, *overlay.network_rules],
            host_executables=merged_execs,
        )

    def allowed_prefixes(self) -> list[list[str]]:
        prefixes = [rule.pattern_tokens() for rule in self.rules if rule.decision == "allow"]
        unique: list[list[str]] = []
        for pref in sorted(prefixes):
            if not unique or unique[-1] != pref:
                unique.append(pref)
        return unique

    def snapshot(self) -> dict[str, Any]:
        allowed = self.allowed_prefixes()
        return {
            "allowed_prefixes": allowed,
            "allowed_prefixes_text": "\n".join(" ".join(pref) for pref in allowed),
            "network_rules": list(self.network_rules),
            "host_executables": {k: list(v) for k, v in self.host_executables.items()},
            "rule_count": len(self.rules),
            "fallback": True,
        }

    def match_rules_for_command(self, argv: Sequence[str]) -> list[_FallbackRuleMatch]:
        if not argv:
            return []
        exact_matches: list[_FallbackRuleMatch] = []
        for rule in self.rules:
            matched = rule.matches_argv(argv, allow_basename_fallback=False)
            if matched is not None:
                exact_matches.append(_FallbackRuleMatch(
                    is_policy_rule=True,
                    decision=rule.decision,
                    matched_prefix=tuple(matched),
                    justification=rule.justification,
                    command=tuple(str(p) for p in argv),
                ))
        if exact_matches:
            return exact_matches
        # Resolve host executable basename for absolute paths (matching Rust resolve_host_executables=True)
        first = str(argv[0])
        is_abs = Path(first).is_absolute() or (len(first) >= 3 and first[1] == ":" and first[2] in "\\/")
        if not is_abs:
            return []
        basename = _executable_lookup_key(_normalize_exe_name(first))
        allowed_paths = self.host_executables.get(basename)
        if allowed_paths is not None and first not in allowed_paths:
            return []
        resolved_matches: list[_FallbackRuleMatch] = []
        for rule in self.rules:
            if _executable_lookup_key(rule.first) != basename:
                if not rule.canonical_matching or rule.first.casefold() != _normalize_exe_name(first).casefold():
                    continue
            rule_host_paths = self.host_executables.get(_executable_lookup_key(rule.first))
            if rule_host_paths is not None and first not in rule_host_paths:
                continue
            matched = rule.matches_argv([_normalize_exe_name(first), *(str(p) for p in argv[1:])], allow_basename_fallback=True)
            if matched is not None:
                matched[0] = first
                resolved_matches.append(_FallbackRuleMatch(
                    is_policy_rule=True,
                    decision=rule.decision,
                    matched_prefix=tuple(matched),
                    justification=rule.justification,
                    command=tuple(str(p) for p in argv),
                ))
        return resolved_matches


def _parse_pattern_token_value(raw: Any, *, op: str, location: dict[str, Any] | None) -> _FallbackPatternToken:
    if isinstance(raw, str):
        if not raw:
            raise NativeExecPolicyError(op, {"message": "pattern token cannot be empty", "location": location})
        return _FallbackPatternToken((raw,))
    if isinstance(raw, Mapping):
        if isinstance(raw.get("token"), str) and raw["token"]:
            return _FallbackPatternToken((raw["token"],))
        any_of = raw.get("any_of")
        if isinstance(any_of, (list, tuple)) and any_of and all(isinstance(item, str) and item for item in any_of):
            return _FallbackPatternToken(tuple(any_of))
        raise NativeExecPolicyError(op, {"message": "Invalid pattern token mapping", "location": location})
    if isinstance(raw, (list, tuple)):
        if not raw or not all(isinstance(item, str) and item for item in raw):
            raise NativeExecPolicyError(op, {"message": "pattern alternatives must be non-empty list of strings", "location": location})
        return _FallbackPatternToken(tuple(raw))
    raise NativeExecPolicyError(op, {"message": f"pattern element must be a string or list of strings (got {type(raw).__name__})", "location": location})


def _parse_example_item(raw: Any, *, op: str, location: dict[str, Any] | None) -> list[str]:
    if isinstance(raw, str):
        try:
            tokens = shlex.split(raw)
        except ValueError as err:
            raise NativeExecPolicyError(op, {"message": f"example string has invalid shell syntax: {err}", "location": location}) from err
        if not tokens:
            raise NativeExecPolicyError(op, {"message": "example cannot be an empty string", "location": location})
        return tokens
    if isinstance(raw, (list, tuple)):
        if not raw or not all(isinstance(item, str) for item in raw):
            raise NativeExecPolicyError(op, {"message": "example tokens must be non-empty list of strings", "location": location})
        return [str(item) for item in raw]
    raise NativeExecPolicyError(op, {"message": "example must be a string or list of strings", "location": location})


class _StarlarkBreak(Exception):
    pass


class _StarlarkContinue(Exception):
    pass


class _StarlarkReturn(Exception):
    def __init__(self, value: Any):
        self.value = value


def _ast_location(path: str, node: ast.AST | None) -> dict[str, Any]:
    lineno = getattr(node, "lineno", 1) or 1
    col = (getattr(node, "col_offset", 0) or 0) + 1
    end_lineno = getattr(node, "end_lineno", lineno) or lineno
    end_col = (getattr(node, "end_col_offset", col - 1) or (col - 1)) + 1
    return {
        "path": path,
        "start": {"line": lineno, "column": col},
        "end": {"line": end_lineno, "column": end_col},
    }


def parse_execpolicy_rules_source(path: str, contents: str, *, op: str = "inspect") -> _FallbackPolicy:
    """Safely evaluate Starlark-subset `.rules` files into a _FallbackPolicy without Python eval/exec."""
    policy = _FallbackPolicy()
    if not contents or not contents.strip():
        return policy
    try:
        tree = ast.parse(contents, filename=path, mode="exec")
    except SyntaxError as err:
        loc = {
            "path": path,
            "start": {"line": err.lineno or 1, "column": err.offset or 1},
            "end": {"line": err.lineno or 1, "column": (err.offset or 1) + 1},
        }
        raise NativeExecPolicyError(op, {"message": f"Failed to parse rules file {path}: {err.msg}", "location": loc}) from err

    pending_validations: list[tuple[list[_FallbackPrefixRule], list[list[str]], list[list[str]], dict[str, Any]]] = []
    step_budget = [10000]

    def tick(node: ast.AST) -> None:
        step_budget[0] -= 1
        if step_budget[0] <= 0:
            raise NativeExecPolicyError(op, {"message": f"Rules evaluation exceeded step limit in {path}", "location": _ast_location(path, node)})

    def builtin_prefix_rule(
        pattern: Any = None,
        decision: Any = None,
        match: Any = None,
        not_match: Any = None,
        justification: Any = None,
        canonical_matching: Any = False,
        *,
        _location: dict[str, Any],
    ) -> None:
        if not isinstance(pattern, (list, tuple)) or not pattern:
            raise NativeExecPolicyError(op, {"message": "pattern cannot be empty", "location": _location})
        norm_decision = "allow" if decision is None else _normalize_decision(decision, allow_prompt_user=True)
        if norm_decision is None:
            raise NativeExecPolicyError(op, {"message": f"Invalid decision: {decision}", "location": _location})
        if justification is not None:
            if not isinstance(justification, str) or not justification.strip():
                raise NativeExecPolicyError(op, {"message": "justification cannot be empty", "location": _location})
        parsed_tokens = [_parse_pattern_token_value(item, op=op, location=_location) for item in pattern]
        first_tok, rest_toks = parsed_tokens[0], tuple(parsed_tokens[1:])
        created: list[_FallbackPrefixRule] = []
        for head in first_tok.alternatives:
            rule = _FallbackPrefixRule(
                first=head,
                rest=rest_toks,
                decision=norm_decision,
                justification=justification,
                canonical_matching=bool(canonical_matching),
            )
            created.append(rule)
            policy.rules.append(rule)
        match_examples = [_parse_example_item(ex, op=op, location=_location) for ex in (match or ())]
        not_match_examples = [_parse_example_item(ex, op=op, location=_location) for ex in (not_match or ())]
        if match_examples or not_match_examples:
            pending_validations.append((created, match_examples, not_match_examples, _location))

    def builtin_network_rule(
        host: Any = None,
        protocol: Any = None,
        decision: Any = None,
        justification: Any = None,
        *,
        _location: dict[str, Any],
    ) -> None:
        if not isinstance(host, str) or not host.strip():
            raise NativeExecPolicyError(op, {"message": "network_rule host must be a non-empty string", "location": _location})
        if not isinstance(protocol, str) or not protocol.strip():
            raise NativeExecPolicyError(op, {"message": "network_rule protocol must be a non-empty string", "location": _location})
        norm_decision = _normalize_decision(decision, allow_prompt_user=False, allow_deny_alias=True)
        if norm_decision is None:
            raise NativeExecPolicyError(op, {"message": f"Invalid network_rule decision: {decision}", "location": _location})
        if justification is not None and (not isinstance(justification, str) or not justification.strip()):
            raise NativeExecPolicyError(op, {"message": "justification cannot be empty", "location": _location})
        policy.network_rules.append({
            "host": host.strip().lower(),
            "protocol": protocol.strip().lower(),
            "decision": norm_decision,
            "justification": justification,
        })

    def builtin_host_executable(
        name: Any = None,
        paths: Any = None,
        *,
        _location: dict[str, Any],
    ) -> None:
        if not isinstance(name, str) or not name or "/" in name or "\\" in name:
            raise NativeExecPolicyError(op, {"message": f"host_executable name must be a bare executable name (got {name})", "location": _location})
        if not isinstance(paths, (list, tuple)):
            raise NativeExecPolicyError(op, {"message": "host_executable paths must be a list of strings", "location": _location})
        parsed_paths: list[str] = []
        for raw_path in paths:
            if not isinstance(raw_path, str) or not (Path(raw_path).is_absolute() or (len(raw_path) >= 3 and raw_path[1] == ":")):
                raise NativeExecPolicyError(op, {"message": f"host_executable paths must be absolute (got {raw_path})", "location": _location})
            if _executable_lookup_key(_normalize_exe_name(raw_path)) != _executable_lookup_key(name):
                raise NativeExecPolicyError(op, {"message": f"host_executable path `{raw_path}` must have basename `{name}`", "location": _location})
            if raw_path not in parsed_paths:
                parsed_paths.append(raw_path)
        policy.host_executables[_executable_lookup_key(name)] = parsed_paths

    safe_builtins: dict[str, Any] = {
        "prefix_rule": builtin_prefix_rule,
        "network_rule": builtin_network_rule,
        "host_executable": builtin_host_executable,
        "len": len,
        "range": range,
        "sorted": sorted,
        "list": list,
        "tuple": tuple,
        "str": str,
        "bool": bool,
        "int": int,
    }
    user_functions: dict[str, ast.FunctionDef] = {}
    global_env: dict[str, Any] = {}

    def eval_expr(node: ast.AST, env: dict[str, Any]) -> Any:
        tick(node)
        if isinstance(node, ast.Constant):
            return node.value
        if isinstance(node, ast.Name):
            if node.id in env:
                return env[node.id]
            if node.id in global_env:
                return global_env[node.id]
            if node.id in safe_builtins:
                return safe_builtins[node.id]
            raise NativeExecPolicyError(op, {"message": f"Undefined identifier `{node.id}` in {path}", "location": _ast_location(path, node)})
        if isinstance(node, ast.List):
            return [eval_expr(elt, env) for elt in node.elts]
        if isinstance(node, ast.Tuple):
            return tuple(eval_expr(elt, env) for elt in node.elts)
        if isinstance(node, ast.Dict):
            return {eval_expr(k, env): eval_expr(v, env) for k, v in zip(node.keys, node.values) if k is not None}
        if isinstance(node, ast.JoinedStr):
            return "".join(str(eval_expr(val, env)) for val in node.values)
        if isinstance(node, ast.FormattedValue):
            return str(eval_expr(node.value, env))
        if isinstance(node, ast.UnaryOp):
            operand = eval_expr(node.operand, env)
            if isinstance(node.op, ast.Not):
                return not operand
            if isinstance(node.op, ast.USub):
                return -operand
            if isinstance(node.op, ast.UAdd):
                return +operand
        if isinstance(node, ast.BinOp):
            left = eval_expr(node.left, env)
            right = eval_expr(node.right, env)
            if isinstance(node.op, ast.Add):
                return left + right
            if isinstance(node.op, ast.Sub):
                return left - right
            if isinstance(node.op, ast.Mult):
                return left * right
        if isinstance(node, ast.BoolOp):
            if isinstance(node.op, ast.And):
                val = True
                for item in node.values:
                    val = eval_expr(item, env)
                    if not val:
                        return val
                return val
            if isinstance(node.op, ast.Or):
                val = False
                for item in node.values:
                    val = eval_expr(item, env)
                    if val:
                        return val
                return val
        if isinstance(node, ast.Compare):
            left = eval_expr(node.left, env)
            for op_node, comp in zip(node.ops, node.comparators):
                right = eval_expr(comp, env)
                if isinstance(op_node, ast.Eq):
                    ok = left == right
                elif isinstance(op_node, ast.NotEq):
                    ok = left != right
                elif isinstance(op_node, ast.In):
                    ok = left in right
                elif isinstance(op_node, ast.NotIn):
                    ok = left not in right
                elif isinstance(op_node, ast.Lt):
                    ok = left < right
                elif isinstance(op_node, ast.LtE):
                    ok = left <= right
                elif isinstance(op_node, ast.Gt):
                    ok = left > right
                elif isinstance(op_node, ast.GtE):
                    ok = left >= right
                else:
                    raise NativeExecPolicyError(op, {"message": f"Unsupported comparison in {path}", "location": _ast_location(path, node)})
                if not ok:
                    return False
                left = right
            return True
        if isinstance(node, ast.IfExp):
            return eval_expr(node.body, env) if eval_expr(node.test, env) else eval_expr(node.orelse, env)
        if isinstance(node, ast.Subscript):
            container = eval_expr(node.value, env)
            key = eval_expr(node.slice, env)
            return container[key]
        if isinstance(node, ast.ListComp) and len(node.generators) == 1:
            gen = node.generators[0]
            out = []
            for item in eval_expr(gen.iter, env):
                sub_env = dict(env)
                bind_target(gen.target, item, sub_env, node)
                if all(eval_expr(cond, sub_env) for cond in gen.ifs):
                    out.append(eval_expr(node.elt, sub_env))
            return out
        if isinstance(node, ast.Call):
            if not isinstance(node.func, ast.Name):
                raise NativeExecPolicyError(op, {"message": f"Unsupported call target in {path}", "location": _ast_location(path, node)})
            fn_name = node.func.id
            args = [eval_expr(arg, env) for arg in node.args]
            kwargs: dict[str, Any] = {}
            for kw in node.keywords:
                if kw.arg is None:
                    raise NativeExecPolicyError(op, {"message": f"Unsupported **kwargs in {path}", "location": _ast_location(path, node)})
                kwargs[kw.arg] = eval_expr(kw.value, env)
            if fn_name in {"prefix_rule", "network_rule", "host_executable"}:
                try:
                    return safe_builtins[fn_name](*args, **kwargs, _location=_ast_location(path, node))
                except TypeError as err:
                    raise NativeExecPolicyError(op, {"message": f"Invalid arguments to {fn_name}: {err}", "location": _ast_location(path, node)}) from err
            if fn_name in safe_builtins:
                return safe_builtins[fn_name](*args, **kwargs)
            if fn_name in user_functions:
                fdef = user_functions[fn_name]
                local_env: dict[str, Any] = {}
                param_names = [a.arg for a in fdef.args.args]
                defaults = [eval_expr(d, global_env) for d in fdef.args.defaults]
                default_offset = len(param_names) - len(defaults)
                for idx, pname in enumerate(param_names):
                    if idx < len(args):
                        local_env[pname] = args[idx]
                    elif pname in kwargs:
                        local_env[pname] = kwargs[pname]
                    elif idx >= default_offset:
                        local_env[pname] = defaults[idx - default_offset]
                    else:
                        raise NativeExecPolicyError(op, {"message": f"Missing argument `{pname}` for `{fn_name}`", "location": _ast_location(path, node)})
                try:
                    for stmt in fdef.body:
                        exec_stmt(stmt, local_env)
                except _StarlarkReturn as ret:
                    return ret.value
                return None
            raise NativeExecPolicyError(op, {"message": f"Unknown function `{fn_name}` in {path}", "location": _ast_location(path, node)})
        raise NativeExecPolicyError(op, {"message": f"Unsupported expression `{type(node).__name__}` in {path}", "location": _ast_location(path, node)})

    def bind_target(target: ast.AST, value: Any, env: dict[str, Any], node: ast.AST) -> None:
        if isinstance(target, ast.Name):
            env[target.id] = value
            return
        if isinstance(target, (ast.Tuple, ast.List)):
            seq = list(value)
            if len(seq) != len(target.elts):
                raise NativeExecPolicyError(op, {"message": f"Unpacking length mismatch in {path}", "location": _ast_location(path, node)})
            for sub_target, sub_val in zip(target.elts, seq):
                bind_target(sub_target, sub_val, env, node)
            return
        raise NativeExecPolicyError(op, {"message": f"Unsupported assignment target in {path}", "location": _ast_location(path, node)})

    def exec_stmt(stmt: ast.AST, env: dict[str, Any]) -> None:
        tick(stmt)
        if isinstance(stmt, ast.Expr):
            eval_expr(stmt.value, env)
        elif isinstance(stmt, ast.Assign):
            value = eval_expr(stmt.value, env)
            for target in stmt.targets:
                bind_target(target, value, env, stmt)
        elif isinstance(stmt, ast.For):
            for item in eval_expr(stmt.iter, env):
                bind_target(stmt.target, item, env, stmt)
                try:
                    for body_stmt in stmt.body:
                        exec_stmt(body_stmt, env)
                except _StarlarkContinue:
                    continue
                except _StarlarkBreak:
                    break
        elif isinstance(stmt, ast.If):
            branch = stmt.body if eval_expr(stmt.test, env) else stmt.orelse
            for body_stmt in branch:
                exec_stmt(body_stmt, env)
        elif isinstance(stmt, ast.FunctionDef):
            user_functions[stmt.name] = stmt
        elif isinstance(stmt, ast.Return):
            raise _StarlarkReturn(eval_expr(stmt.value, env) if stmt.value is not None else None)
        elif isinstance(stmt, ast.Pass):
            return
        elif isinstance(stmt, ast.Break):
            raise _StarlarkBreak()
        elif isinstance(stmt, ast.Continue):
            raise _StarlarkContinue()
        else:
            raise NativeExecPolicyError(op, {"message": f"Unsupported statement `{type(stmt).__name__}` in {path}", "location": _ast_location(path, stmt)})

    for stmt in tree.body:
        exec_stmt(stmt, global_env)

    # Validate match / not_match examples just like Codex PolicyBuilder::validate_pending_examples_from.
    for rules_group, matches, not_matches, loc in pending_validations:
        sub_policy = _FallbackPolicy(rules=rules_group, host_executables=policy.host_executables)
        for example in not_matches:
            if sub_policy.match_rules_for_command(example):
                raise NativeExecPolicyError(op, {
                    "message": f"not_match example {example!r} unexpectedly matched rule",
                    "location": loc,
                })
        for example in matches:
            if not sub_policy.match_rules_for_command(example):
                raise NativeExecPolicyError(op, {
                    "message": f"match example {example!r} did not match rule",
                    "location": loc,
                })
    return policy


def _build_requirements_policy(raw_reqs: Any, *, op: str) -> _FallbackPolicy:
    policy = _FallbackPolicy()
    if raw_reqs is None:
        return policy
    if not isinstance(raw_reqs, Mapping):
        raise NativeExecPolicyError(op, {"message": "Invalid requirements_rules table", "location": None})
    raw_prefix = raw_reqs.get("prefix_rules")
    if raw_prefix is None:
        raise NativeExecPolicyError(op, {"message": "requirements_rules missing prefix_rules", "location": None})
    if not isinstance(raw_prefix, list):
        raise NativeExecPolicyError(op, {"message": "requirements_rules.prefix_rules must be a list", "location": None})
    for item in raw_prefix:
        if not isinstance(item, Mapping):
            raise NativeExecPolicyError(op, {"message": "Invalid prefix_rule in requirements_rules", "location": None})
        raw_pattern = item.get("pattern")
        if not isinstance(raw_pattern, list) or not raw_pattern:
            raise NativeExecPolicyError(op, {"message": "Invalid prefix_rule pattern in requirements_rules", "location": None})
        norm_decision = _normalize_decision(item.get("decision"), allow_prompt_user=True)
        if norm_decision is None:
            raise NativeExecPolicyError(op, {"message": f"Invalid decision in requirements_rules: {item.get('decision')}", "location": None})
        if norm_decision == "allow":
            raise NativeExecPolicyError(op, {"message": "allow decision is not permitted in requirements.toml", "location": None})
        justification = item.get("justification")
        if justification is not None and (not isinstance(justification, str) or not justification.strip()):
            raise NativeExecPolicyError(op, {"message": "justification cannot be empty", "location": None})
        tokens = [_parse_pattern_token_value(tok, op=op, location=None) for tok in raw_pattern]
        first_tok, rest_toks = tokens[0], tuple(tokens[1:])
        for head in first_tok.alternatives:
            policy.rules.append(_FallbackPrefixRule(
                first=head,
                rest=rest_toks,
                decision=norm_decision,
                justification=justification,
                canonical_matching=bool(item.get("canonical_matching", False)),
            ))
    return policy


def _is_dangerous_command_fallback(argv: Sequence[str]) -> str | None:
    """Minimal dangerous-command heuristic mirroring Codex is_dangerous_command."""
    if not argv:
        return None
    exe = _normalize_exe_name(str(argv[0])).lower().removesuffix(".exe")
    args = [str(a) for a in argv[1:]]
    if exe == "rm":
        for arg in args:
            if arg == "--":
                break
            if arg == "--force" or (arg.startswith("-") and not arg.startswith("--") and "f" in arg[1:]):
                return "forced_rm"
    if exe == "git" and args:
        sub = args[0]
        if sub == "reset" and any(a == "--hard" for a in args[1:]):
            return "other"
        if sub == "clean" and any(a.startswith("-") and "f" in a[1:] for a in args[1:] if a != "--"):
            return "other"
        if sub == "push" and any(a in {"-f", "--force", "--force-with-lease"} for a in args[1:]):
            return "other"
    if exe == "sudo":
        return _is_dangerous_command_fallback(args)
    return None


def _prompt_is_rejected_by_policy(approval_policy: Any, prompt_is_rule: bool) -> str | None:
    if approval_policy == "never":
        return _PROMPT_CONFLICT_REASON
    if isinstance(approval_policy, Mapping):
        granular = approval_policy.get("granular") if isinstance(approval_policy.get("granular"), Mapping) else approval_policy
        if prompt_is_rule:
            if granular.get("rules") is False:
                return _REJECT_RULES_APPROVAL_REASON
            return None
        if granular.get("sandbox_approval") is False:
            return _REJECT_SANDBOX_APPROVAL_REASON
        return None
    return None


def _render_unmatched_decision(
    argv: Sequence[str],
    *,
    approval_policy: Any,
    permission_profile: Mapping[str, Any],
    windows_sandbox_level: str,
    sandbox_permissions: str,
) -> tuple[str, str | None]:
    dangerous = _is_dangerous_command_fallback(argv)
    fs_policy = permission_profile.get("file_system") if isinstance(permission_profile.get("file_system"), Mapping) else {}
    fs_kind = str(fs_policy.get("kind") or "restricted")
    managed_fs_without_sandbox = (
        sys.platform == "win32"
        and windows_sandbox_level == "disabled"
        and bool(permission_profile.get("managed", False))
        and fs_kind == "restricted"
        and not bool(fs_policy.get("full_disk_write", False))
    )
    if dangerous is not None or managed_fs_without_sandbox:
        return ("forbidden" if approval_policy == "never" else "prompt"), dangerous
    if approval_policy == "never":
        return "allow", None
    if approval_policy == "untrusted":
        return "prompt", None
    # on-request / on-failure / granular
    if fs_kind in {"unrestricted", "external-sandbox"}:
        return "allow", None
    if sandbox_permissions != "use_default":
        return "prompt", None
    return "allow", None


def _format_shlex_cmd(argv: Sequence[str]) -> str:
    try:
        return shlex.join([str(p) for p in argv])
    except Exception:
        return " ".join(str(p) for p in argv)


def _derive_forbidden_reason(approval_command: Sequence[str], matches: Sequence[_FallbackRuleMatch], dangerous_kind: str | None) -> str:
    cmd_str = _format_shlex_cmd(approval_command)
    forbidden_rules = [m for m in matches if m.is_policy_rule and m.decision == "forbidden"]
    if forbidden_rules:
        best = max(forbidden_rules, key=lambda m: len(m.matched_prefix))
        if best.justification:
            return f"`{cmd_str}` rejected: {best.justification}"
        prefix_str = _format_shlex_cmd(best.matched_prefix)
        return f"`{cmd_str}` rejected: policy forbids commands starting with `{prefix_str}`"
    if dangerous_kind == "forced_rm":
        return f"`{cmd_str}` rejected: rm -f style commands are not permitted. Use a safer approach"
    return f"`{cmd_str}` rejected: blocked by policy"


def _derive_prompt_reason(approval_command: Sequence[str], decision: str, matches: Sequence[_FallbackRuleMatch]) -> str | None:
    cmd_str = _format_shlex_cmd(approval_command)
    prompt_rules = [m for m in matches if m.is_policy_rule and m.decision == decision]
    if not prompt_rules:
        return None
    best = max(prompt_rules, key=lambda m: len(m.matched_prefix))
    if best.justification:
        return f"`{cmd_str}` requires approval: {best.justification}"
    return f"`{cmd_str}` requires approval by policy"


def _load_fallback_base_policy(payload: Mapping[str, Any], *, op: str) -> _FallbackPolicy:
    policy = _FallbackPolicy()
    for src in (payload.get("sources") or ()):
        if isinstance(src, Mapping):
            parsed = parse_execpolicy_rules_source(str(src.get("path") or "<memory>"), str(src.get("contents") or ""), op=op)
            policy = policy.merge_overlay(parsed)
    req_policy = _build_requirements_policy(payload.get("requirements_rules"), op=op)
    policy = policy.merge_overlay(req_policy)
    for raw_prefix in (payload.get("approved_prefixes") or ()):
        if isinstance(raw_prefix, (list, tuple)) and raw_prefix:
            tokens = [str(tok) for tok in raw_prefix]
            existing = policy.match_rules_for_command(tokens)
            already_allowed = (
                bool(existing)
                and max((_DECISION_ORDER[m.decision] for m in existing), default=-1) == _DECISION_ORDER["allow"]
            )
            if not already_allowed:
                policy.rules.append(_FallbackPrefixRule(
                    first=tokens[0],
                    rest=tuple(_FallbackPatternToken((t,)) for t in tokens[1:]),
                    decision="allow",
                ))
    return policy


def evaluate_python_fallback(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Fail-closed Python fallback with full compound-command splitting and .rules evaluation."""
    op = str(payload.get("operation") or "")
    if op == "identity":
        return {"ok": True, "source_commit": SOURCE_COMMIT, "fallback": True, "engine": "python-fallback"}
    if op == "append_allow_prefix":
        target_path = Path(str(payload.get("path") or ""))
        prefix = [str(token) for token in (payload.get("prefix") or ()) if isinstance(token, str) and token]
        if not prefix or not str(target_path):
            raise NativeExecPolicyError(op, {"message": "Invalid allow prefix amendment", "location": None})
        target_path.parent.mkdir(parents=True, exist_ok=True)
        rule_line = f'prefix_rule(pattern={json.dumps(prefix, ensure_ascii=False)}, decision="allow")\n'
        with target_path.open("a", encoding="utf-8") as fh:
            fh.write(rule_line)
        return {"ok": True, "path": str(target_path), "prefix": prefix, "fallback": True}

    ignore_allow = bool(payload.get("ignore_allow_prefix_rules", False))
    base_loaded = _load_fallback_base_policy(payload, op=op)
    base_policy = base_loaded.clone_without_allow_prefix_rules() if ignore_allow else base_loaded

    if op == "inspect":
        return {"ok": True, "policy": base_policy.snapshot(), "fallback": True}

    if op == "command_requirement":
        env_policy = _FallbackPolicy()
        for src in (payload.get("environment_sources") or ()):
            if isinstance(src, Mapping):
                parsed_env = parse_execpolicy_rules_source(
                    str(src.get("path") or "<env>"), str(src.get("contents") or ""), op=op
                )
                env_policy = env_policy.merge_overlay(parsed_env)
        effective_policy = base_policy.merge_overlay(env_policy)

        raw_command = [str(part) for part in (payload.get("command") or ()) if part is not None]
        configured_shell = str(payload.get("configured_shell") or "")
        shell_mode = str(payload.get("shell_mode") or "normal")
        approval_policy = payload.get("approval_policy")
        permission_profile = payload.get("permission_profile") if isinstance(payload.get("permission_profile"), Mapping) else {}
        windows_sandbox_level = str(payload.get("windows_sandbox_level") or "disabled")
        sandbox_permissions = str(payload.get("sandbox_permissions") or "use_default")
        requested_prefix_rule = payload.get("prefix_rule")

        approval_command = _shell_approval_command(raw_command, configured_shell, shell_mode)
        is_shell_invocation = _extract_bash_command(raw_command) is not None
        plain_commands = parse_shell_lc_plain_commands(raw_command)
        extra_restriction_commands: list[list[str]] = []

        if plain_commands:
            commands = [list(cmd) for cmd in plain_commands]
        else:
            commands = [list(raw_command)] if raw_command else []
            if is_shell_invocation:
                extra_restriction_commands = _extract_literal_subcommands_for_restriction(raw_command)

        if len(approval_command) != len(raw_command) and approval_command:
            commands.insert(0, list(approval_command))

        all_matches: list[_FallbackRuleMatch] = []
        dangerous_kind: str | None = None
        per_command_explicit_allow: list[bool] = []

        for argv in commands:
            rule_matches = effective_policy.match_rules_for_command(argv)
            if rule_matches:
                all_matches.extend(rule_matches)
                has_explicit_allow = any(m.decision == "allow" for m in rule_matches)
                has_restrictive = any(_DECISION_ORDER[m.decision] > _DECISION_ORDER["allow"] for m in rule_matches)
                per_command_explicit_allow.append(has_explicit_allow and not has_restrictive)
            else:
                heur_dec, danger = _render_unmatched_decision(
                    argv,
                    approval_policy=approval_policy,
                    permission_profile=permission_profile,
                    windows_sandbox_level=windows_sandbox_level,
                    sandbox_permissions=sandbox_permissions,
                )
                if danger is not None and dangerous_kind is None:
                    dangerous_kind = danger
                all_matches.append(_FallbackRuleMatch(
                    is_policy_rule=False,
                    decision=heur_dec,
                    matched_prefix=(),
                    command=tuple(argv),
                ))
                per_command_explicit_allow.append(False)

        # For complex shell scripts (subshells, redirections, command substitutions, control flow):
        # evaluate statically visible subcommands strictly to tighten (forbidden/prompt/prompt-user),
        # NEVER to allow or bypass the sandbox.
        for sub_argv in extra_restriction_commands:
            sub_matches = effective_policy.match_rules_for_command(sub_argv)
            restrictive_matches = [
                m for m in sub_matches if _DECISION_ORDER[m.decision] > _DECISION_ORDER["allow"]
            ]
            if restrictive_matches:
                all_matches.extend(restrictive_matches)
            else:
                sub_danger = _is_dangerous_command_fallback(sub_argv)
                if sub_danger is not None:
                    if dangerous_kind is None:
                        dangerous_kind = sub_danger
                    all_matches.append(_FallbackRuleMatch(
                        is_policy_rule=False,
                        decision="forbidden" if approval_policy == "never" else "prompt",
                        matched_prefix=(),
                        command=tuple(sub_argv),
                    ))

        if not all_matches:
            final_decision = "prompt"
        else:
            final_decision = max(
                (m.decision for m in all_matches),
                key=lambda d: _DECISION_ORDER[d],
            )

        requirement: dict[str, Any]
        if final_decision == "forbidden":
            requirement = {
                "kind": "forbidden",
                "reason": _derive_forbidden_reason(approval_command, all_matches, dangerous_kind),
                "bypass_sandbox": False,
                "proposed_execpolicy_amendment": None,
            }
        elif final_decision in {"prompt", "prompt-user"}:
            prompt_is_rule = any(m.is_policy_rule and m.decision == final_decision for m in all_matches)
            allow_dangerous_prompt = (
                isinstance(approval_policy, Mapping)
                and (approval_policy.get("granular") or approval_policy).get("sandbox_approval") is False
                and not prompt_is_rule
                and dangerous_kind is not None
                and sandbox_permissions == "use_default"
            )
            rejection = None if allow_dangerous_prompt else _prompt_is_rejected_by_policy(approval_policy, prompt_is_rule)
            if rejection is not None:
                if not prompt_is_rule and dangerous_kind == "forced_rm":
                    rejection = "rm -f style commands are not permitted. Use a safer approach"
                requirement = {
                    "kind": "forbidden",
                    "reason": rejection,
                    "bypass_sandbox": False,
                    "proposed_execpolicy_amendment": None,
                }
            elif final_decision == "prompt-user":
                requirement = {
                    "kind": "needs_human_approval",
                    "reason": _derive_prompt_reason(approval_command, final_decision, all_matches),
                    "bypass_sandbox": False,
                    "proposed_execpolicy_amendment": None,
                }
            else:
                proposed_amendment: dict[str, Any] | None = None
                if not ignore_allow and not allow_dangerous_prompt:
                    if isinstance(requested_prefix_rule, list) and requested_prefix_rule and all(isinstance(t, str) and t for t in requested_prefix_rule):
                        # Only accept requested prefix_rule if it does not conflict with forbidden/prompt rules
                        # and covers a single plain command cleanly.
                        if len(commands) == 1 and commands[0][: len(requested_prefix_rule)] == requested_prefix_rule:
                            proposed_amendment = {"command": list(requested_prefix_rule)}
                    elif len(commands) == 1 and not prompt_is_rule and commands[0]:
                        proposed_amendment = {"command": list(commands[0])}
                requirement = {
                    "kind": "needs_approval",
                    "reason": _derive_prompt_reason(approval_command, final_decision, all_matches),
                    "bypass_sandbox": False,
                    "proposed_execpolicy_amendment": proposed_amendment,
                }
        else:
            # Decision is "allow": only bypass sandbox when EVERY segment is explicitly matched by an allow PrefixRule,
            # and for complex unparsed shell invocations never bypass unless there are no unapproved subcommands.
            can_bypass = (
                bool(commands)
                and all(per_command_explicit_allow)
                and not (is_shell_invocation and not plain_commands)
            )
            requirement = {
                "kind": "skip",
                "reason": None,
                "bypass_sandbox": can_bypass,
                "proposed_execpolicy_amendment": None,
            }

        return {
            "ok": True,
            "requirement": requirement,
            "evaluation": {
                "decision": final_decision,
                "matchedRules": [m.to_dict() for m in all_matches],
            },
            "commands": commands,
            "command_origin": "Generic",
            "approval_command": approval_command,
            "prompt_policy": base_policy.snapshot(),
            "execution_policy": effective_policy.snapshot(),
            "fallback": True,
        }

    raise NativeExecPolicyError(op, {"message": f"Unsupported execpolicy operation: {op}", "location": None})
