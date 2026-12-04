"""Process transport to the bundled, pinned Source execution-policy engine."""
from __future__ import annotations

from copy import deepcopy
import json
import ntpath
import os
import platform
from pathlib import Path
import subprocess
import sys
import sysconfig
from typing import Any, Mapping, Sequence


SOURCE_COMMIT = "970111f6cb62cc02fe36a82ea7d71b37a2889c97"
_PROMPT_USER_DECISIONS = frozenset({"prompt-user", "prompt_user"})


def _normalize_exe_token(token: str) -> str:
    cleaned = str(token or "").strip()
    if not cleaned:
        return ""
    base = ntpath.basename(cleaned.replace("\\", "/"))
    return base or cleaned


def _pattern_token_matches(spec: Any, actual: str, *, position: int, canonical_matching: bool) -> bool:
    if isinstance(spec, str):
        candidates = (spec,)
    elif isinstance(spec, Mapping):
        if isinstance(spec.get("token"), str):
            candidates = (spec["token"],)
        elif isinstance(spec.get("any_of"), Sequence) and not isinstance(spec.get("any_of"), (str, bytes)):
            candidates = tuple(str(item) for item in spec["any_of"] if isinstance(item, str))
        else:
            return False
    else:
        return False
    if not candidates:
        return False
    if actual in candidates:
        return True
    if position == 0:
        actual_base = _normalize_exe_token(actual)
        actual_lower = actual_base.lower().removesuffix(".exe")
        for cand in candidates:
            cand_base = _normalize_exe_token(cand)
            if actual_base == cand_base:
                return True
            if (canonical_matching or sys.platform == "win32") and actual_lower == cand_base.lower().removesuffix(".exe"):
                return True
    return False


def _prefix_rule_matches_argv(rule: Mapping[str, Any], argv: Sequence[str]) -> bool:
    pattern = rule.get("pattern")
    if not isinstance(pattern, Sequence) or isinstance(pattern, (str, bytes)) or not pattern:
        return False
    if len(argv) < len(pattern):
        return False
    canonical = bool(rule.get("canonical_matching", False))
    for idx, token_spec in enumerate(pattern):
        if not _pattern_token_matches(token_spec, str(argv[idx]), position=idx, canonical_matching=canonical):
            return False
    return True


def _extract_prompt_user_rules(payload: Mapping[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Rewrite managed `prompt-user` rules to `prompt` for the pinned binary while retaining them."""
    raw_rules = payload.get("requirements_rules")
    if not isinstance(raw_rules, Mapping):
        return dict(payload), []
    prefix_rules = raw_rules.get("prefix_rules")
    if not isinstance(prefix_rules, list):
        return dict(payload), []
    prompt_user_rules: list[dict[str, Any]] = []
    sanitized_prefix_rules: list[Any] = []
    changed = False
    for entry in prefix_rules:
        if isinstance(entry, Mapping) and str(entry.get("decision") or "").strip().lower() in _PROMPT_USER_DECISIONS:
            copied = deepcopy(dict(entry))
            prompt_user_rules.append(copied)
            rewritten = deepcopy(dict(entry))
            rewritten["decision"] = "prompt"
            sanitized_prefix_rules.append(rewritten)
            changed = True
        else:
            sanitized_prefix_rules.append(entry)
    if not changed:
        return dict(payload), []
    rewritten_payload = dict(payload)
    rewritten_rules = dict(raw_rules)
    rewritten_rules["prefix_rules"] = sanitized_prefix_rules
    rewritten_payload["requirements_rules"] = rewritten_rules
    return rewritten_payload, prompt_user_rules


def packaged_execpolicy_directory() -> Path:
    override = str(os.environ.get("MINICODE_EXECPOLICY_DIR") or "").strip()
    if override:
        return Path(override).expanduser()
    # Select the binary for this interpreter without a Windows management query.
    machine = (sysconfig.get_platform().removeprefix("win-")
        if sys.platform == "win32" else platform.machine().lower())
    target = {
        ("win32", "amd64"): "x86_64-pc-windows-msvc",
        ("win32", "x86_64"): "x86_64-pc-windows-msvc",
        ("win32", "arm64"): "aarch64-pc-windows-msvc",
        ("linux", "x86_64"): "x86_64-unknown-linux-gnu",
        ("linux", "aarch64"): "aarch64-unknown-linux-gnu",
        ("linux", "arm64"): "aarch64-unknown-linux-gnu",
        ("darwin", "arm64"): "aarch64-apple-darwin",
        ("darwin", "x86_64"): "x86_64-apple-darwin",
    }[(sys.platform, machine)]
    return Path(__file__).with_name("resources") / "execpolicy" / target


class NativeExecPolicyError(RuntimeError):
    """The real Source engine rejected a policy or durable amendment."""

    def __init__(self, operation: str, error: dict[str, Any]):
        super().__init__(error["message"])
        self.operation = operation
        self.error = error
        self.location = error["location"]


class NativeExecPolicyProcessError(RuntimeError):
    def __init__(self, returncode: int, stderr: str):
        super().__init__(f"Native execpolicy exited with {returncode}: {stderr}")
        self.returncode = returncode
        self.stderr = stderr


class NativeExecPolicyRuntime:
    def __init__(self, directory: Path | None = None):
        self.directory = (Path(directory) if directory is not None else packaged_execpolicy_directory()).resolve()
        self.binary = self.directory / ("minicode-execpolicy.exe" if sys.platform == "win32" else "minicode-execpolicy")

    def invoke(self, payload: dict[str, Any]) -> dict[str, Any]:
        native_payload, prompt_user_rules = _extract_prompt_user_rules(payload)
        result = subprocess.run([str(self.binary)], cwd=self.directory,
            input=json.dumps(native_payload, ensure_ascii=False).encode("utf-8"),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
            check=False)
        if result.returncode not in (0, 1):
            raise NativeExecPolicyProcessError(result.returncode, result.stderr.decode("utf-8"))
        value = json.loads(result.stdout)
        if result.returncode == 1:
            raise NativeExecPolicyError(payload["operation"], value["error"])
        if (
            prompt_user_rules
            and payload.get("operation") == "command_requirement"
            and isinstance(value, dict)
            and isinstance(value.get("requirement"), dict)
            and value["requirement"].get("kind") == "needs_approval"
        ):
            parsed_commands = value.get("commands")
            if isinstance(parsed_commands, list):
                matched_rule = next(
                    (
                        rule
                        for argv in parsed_commands
                        if isinstance(argv, list) and argv
                        for rule in prompt_user_rules
                        if _prefix_rule_matches_argv(rule, argv)
                    ),
                    None,
                )
                if matched_rule is not None:
                    req = dict(value["requirement"])
                    req["kind"] = "needs_human_approval"
                    req["proposed_execpolicy_amendment"] = None
                    if not req.get("reason") and isinstance(matched_rule.get("justification"), str) and matched_rule["justification"].strip():
                        req["reason"] = matched_rule["justification"].strip()
                    value["requirement"] = req
        return value

    def identity(self) -> dict[str, Any]:
        return self.invoke({"operation": "identity"})
