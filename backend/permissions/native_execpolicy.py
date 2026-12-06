"""Process transport to the bundled, pinned Source execution-policy engine."""
from __future__ import annotations

from copy import deepcopy
import json
import ntpath
import os
import platform
from pathlib import Path
import shlex
import shutil
import signal
import subprocess
import sys
import sysconfig
from typing import Any, Mapping, Sequence

from backend.async_cleanup import to_thread_cancel_safe

SOURCE_COMMIT = "970111f6cb62cc02fe36a82ea7d71b37a2889c97"
_PROMPT_USER_DECISIONS = frozenset({"prompt-user", "prompt_user"})
DEFAULT_INVOKE_TIMEOUT_SECONDS = 15.0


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


def _default_invoke_timeout() -> float:
    raw = str(os.environ.get("MINICODE_EXECPOLICY_TIMEOUT_SECONDS") or "").strip()
    if raw:
        try:
            parsed = float(raw)
            if parsed > 0:
                return parsed
        except ValueError:
            pass
    return DEFAULT_INVOKE_TIMEOUT_SECONDS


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
    }.get((sys.platform, machine))
    if target is not None:
        packaged = Path(__file__).with_name("resources") / "execpolicy" / target
        binary_name = "minicode-execpolicy.exe" if sys.platform == "win32" else "minicode-execpolicy"
        if (packaged / binary_name).is_file():
            return packaged
    which_bin = shutil.which("minicode-execpolicy")
    if which_bin:
        return Path(which_bin).resolve().parent
    return Path(__file__).with_name("resources") / "execpolicy" / (target or f"{machine}-{sys.platform}")


def _extract_fallback_commands(command: Sequence[str]) -> list[list[str]]:
    argv = [str(part) for part in command if part is not None]
    if not argv:
        return []
    if len(argv) >= 3:
        exe = _normalize_exe_token(argv[0]).lower().removesuffix(".exe")
        if exe in {"bash", "zsh", "sh"} and argv[1] in {"-c", "-lc"}:
            try:
                parsed = shlex.split(argv[2])
                if parsed:
                    return [parsed]
            except ValueError:
                pass
    return [argv]


def _invoke_python_fallback(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Fail-closed fallback when the native execpolicy binary is unavailable on this platform."""
    op = str(payload.get("operation") or "")
    if op == "identity":
        return {"source_commit": SOURCE_COMMIT, "fallback": True, "engine": "python-fallback"}
    if op == "append_allow_prefix":
        target_path = Path(str(payload.get("path") or ""))
        prefix = [str(token) for token in (payload.get("prefix") or ()) if isinstance(token, str) and token]
        if not prefix or not str(target_path):
            raise NativeExecPolicyError(op, {"message": "Invalid allow prefix amendment", "location": None})
        target_path.parent.mkdir(parents=True, exist_ok=True)
        rule_line = f"prefix_rule(pattern={json.dumps(prefix, ensure_ascii=False)}, decision=\"allow\")\n"
        with target_path.open("a", encoding="utf-8") as fh:
            fh.write(rule_line)
        return {"ok": True, "fallback": True}
    raw_reqs = payload.get("requirements_rules")
    req_rules: list[dict[str, Any]] = []
    if isinstance(raw_reqs, Mapping):
        raw_prefix = raw_reqs.get("prefix_rules")
        if isinstance(raw_prefix, list):
            for item in raw_prefix:
                if not isinstance(item, Mapping) or not isinstance(item.get("pattern"), list) or not item["pattern"]:
                    raise NativeExecPolicyError(op, {"message": "Invalid prefix_rule in requirements_rules", "location": None})
                req_rules.append(dict(item))
    approved_prefixes = [
        [str(tok) for tok in prefix]
        for prefix in (payload.get("approved_prefixes") or ())
        if isinstance(prefix, list) and prefix
    ]
    ignore_allow = bool(payload.get("ignore_allow_prefix_rules", False))
    if op == "inspect":
        allowed_lines: list[str] = []
        if not ignore_allow:
            for prefix in approved_prefixes:
                allowed_lines.append(" ".join(prefix))
            for rule in req_rules:
                if str(rule.get("decision") or "").strip().lower() == "allow":
                    tokens = [
                        tok if isinstance(tok, str) else str(tok.get("token") or "")
                        for tok in rule.get("pattern") or ()
                    ]
                    if all(tokens):
                        allowed_lines.append(" ".join(tokens))
        return {
            "policy": {
                "allowed_prefixes_text": "\n".join(dict.fromkeys(allowed_lines)),
                "fallback": True,
            }
        }
    if op == "command_requirement":
        raw_command = payload.get("command") or []
        commands = _extract_fallback_commands(raw_command)
        # 1) Managed/requirements forbidden rules take highest precedence (fail-closed)
        for argv in commands:
            for rule in req_rules:
                dec = str(rule.get("decision") or "").strip().lower()
                if dec == "forbidden" and _prefix_rule_matches_argv(rule, argv):
                    return {
                        "commands": commands,
                        "requirement": {
                            "kind": "forbidden",
                            "reason": str(rule.get("justification") or "Command forbidden by execpolicy."),
                            "bypass_sandbox": False,
                            "proposed_execpolicy_amendment": None,
                        },
                        "fallback": True,
                    }
        # 2) Managed prompt-user / prompt rules
        for argv in commands:
            for rule in req_rules:
                dec = str(rule.get("decision") or "").strip().lower()
                if dec in _PROMPT_USER_DECISIONS and _prefix_rule_matches_argv(rule, argv):
                    return {
                        "commands": commands,
                        "requirement": {
                            "kind": "needs_human_approval",
                            "reason": str(rule.get("justification") or "Command requires human approval."),
                            "bypass_sandbox": False,
                            "proposed_execpolicy_amendment": None,
                        },
                        "fallback": True,
                    }
                if dec == "prompt" and _prefix_rule_matches_argv(rule, argv):
                    return {
                        "commands": commands,
                        "requirement": {
                            "kind": "needs_approval",
                            "reason": str(rule.get("justification") or "Command requires approval."),
                            "bypass_sandbox": False,
                            "proposed_execpolicy_amendment": None,
                        },
                        "fallback": True,
                    }
        # 3) Check explicit allow prefix rules unless ignored
        if not ignore_allow:
            all_allowed = bool(commands)
            for argv in commands:
                matched_allow = any(
                    len(argv) >= len(pref) and all(argv[i] == pref[i] for i in range(len(pref)))
                    for pref in approved_prefixes
                ) or any(
                    str(rule.get("decision") or "").strip().lower() == "allow" and _prefix_rule_matches_argv(rule, argv)
                    for rule in req_rules
                )
                if not matched_allow:
                    all_allowed = False
                    break
            if all_allowed:
                return {
                    "commands": commands,
                    "requirement": {"kind": "skip", "reason": None, "bypass_sandbox": True, "proposed_execpolicy_amendment": None},
                    "fallback": True,
                }
        approval_policy = payload.get("approval_policy")
        sandbox_permissions = str(payload.get("sandbox_permissions") or "use_default")
        if approval_policy == "never" and sandbox_permissions == "use_default":
            return {
                "commands": commands,
                "requirement": {"kind": "skip", "reason": None, "bypass_sandbox": False, "proposed_execpolicy_amendment": None},
                "fallback": True,
            }
        # Fail-closed default: require approval when native evaluator is absent
        return {
            "commands": commands,
            "requirement": {
                "kind": "needs_approval",
                "reason": None,
                "bypass_sandbox": False,
                "proposed_execpolicy_amendment": {"command": commands[0]} if commands else None,
            },
            "fallback": True,
        }
    raise NativeExecPolicyError(op, {"message": f"Unsupported execpolicy operation: {op}", "location": None})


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
    def __init__(self, directory: Path | None = None, *, timeout_seconds: float | None = None):
        self.directory = (Path(directory) if directory is not None else packaged_execpolicy_directory()).resolve()
        self.binary = self.directory / ("minicode-execpolicy.exe" if sys.platform == "win32" else "minicode-execpolicy")
        self.timeout_seconds = timeout_seconds

    @property
    def available(self) -> bool:
        return self.binary.is_file() and os.access(self.binary, os.X_OK)

    def invoke(self, payload: dict[str, Any], *, timeout: float | None = None) -> dict[str, Any]:
        if not self.available:
            return _invoke_python_fallback(payload)
        effective_timeout = (
            timeout
            if timeout is not None
            else (self.timeout_seconds if self.timeout_seconds is not None else _default_invoke_timeout())
        )
        native_payload, prompt_user_rules = _extract_prompt_user_rules(payload)
        stdin_bytes = json.dumps(native_payload, ensure_ascii=False).encode("utf-8")
        popen_kwargs: dict[str, Any] = {
            "cwd": self.directory,
            "stdin": subprocess.PIPE,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
        }
        if sys.platform == "win32":
            popen_kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
        else:
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen([str(self.binary)], **popen_kwargs)
        try:
            stdout_bytes, stderr_bytes = proc.communicate(input=stdin_bytes, timeout=effective_timeout)
        except subprocess.TimeoutExpired as exc:
            if sys.platform != "win32":
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    proc.kill()
            else:
                proc.kill()
            try:
                _, tail_err = proc.communicate(timeout=2.0)
            except Exception:
                tail_err = b""
            stderr_tail = (tail_err or (exc.stderr if isinstance(exc.stderr, bytes) else b"")).decode(
                "utf-8", errors="replace"
            ).strip()
            detail = f"Native execpolicy timed out after {effective_timeout:g}s"
            if stderr_tail:
                detail = f"{detail}: {stderr_tail}"
            raise NativeExecPolicyProcessError(-1, detail) from exc
        if proc.returncode not in (0, 1):
            raise NativeExecPolicyProcessError(proc.returncode, stderr_bytes.decode("utf-8", errors="replace"))
        try:
            value = json.loads(stdout_bytes.decode("utf-8", errors="replace"))
        except ValueError as exc:
            stderr_text = stderr_bytes.decode("utf-8", errors="replace").strip()
            raise NativeExecPolicyProcessError(
                proc.returncode,
                f"Invalid JSON from native execpolicy: {exc}" + (f" ({stderr_text})" if stderr_text else ""),
            ) from exc
        if proc.returncode == 1:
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

    async def ainvoke(self, payload: dict[str, Any], *, timeout: float | None = None) -> dict[str, Any]:
        return await to_thread_cancel_safe(self.invoke, payload, timeout=timeout)

    def identity(self) -> dict[str, Any]:
        return self.invoke({"operation": "identity"})
