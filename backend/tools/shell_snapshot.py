"""Opt-in POSIX shell startup snapshot capture and command reuse helpers."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from contextlib import suppress
import os
from pathlib import Path
import re
import shlex
import signal
import sys
import tempfile
import time

from fnmatch import fnmatchcase
import anyio

from backend.network.credential_broker import (
    AWS_CA_BUNDLE_ENV_KEY,
    PROXY_ENV_KEYS,
    is_managed_mitm_ca_trust_bundle_path,
    is_managed_proxy_env_var,
    marked_credential_dummy_env_keys,
)
from backend.runtime_env import (
    ShellEnvironmentPolicy,
    _UNIX_CORE_ENV_NAMES,
    _WINDOWS_CORE_ENV_NAMES,
    shell_subprocess_env,
)


def _matches_env_patterns(name: str, patterns: tuple[str, ...]) -> bool:
    upper = name.upper()
    return any(fnmatchcase(upper, str(pat).upper()) for pat in patterns)


def _apply_policy_to_mapping(
    raw_env: Mapping[str, str],
    policy: ShellEnvironmentPolicy,
    *,
    include_set_values: bool = True,
) -> dict[str, str]:
    resolved = ShellEnvironmentPolicy.from_mapping(policy)
    if resolved.inherit == "none":
        env: dict[str, str] = {}
    elif resolved.inherit == "core":
        core = _WINDOWS_CORE_ENV_NAMES if os.name == "nt" else _UNIX_CORE_ENV_NAMES
        env = {k: str(v) for k, v in raw_env.items() if k.upper() in core}
    else:
        env = {k: str(v) for k, v in raw_env.items()}

    if not resolved.ignore_default_excludes:
        env = {
            k: v
            for k, v in env.items()
            if not _matches_env_patterns(k, ("*KEY*", "*SECRET*", "*TOKEN*"))
        }
    if resolved.exclude:
        env = {
            k: v
            for k, v in env.items()
            if not _matches_env_patterns(k, resolved.exclude)
        }
    if include_set_values:
        env.update({str(k): str(v) for k, v in resolved.set_values.items()})
    if resolved.include_only:
        env = {
            k: v
            for k, v in env.items()
            if _matches_env_patterns(k, resolved.include_only)
        }
    return env

_EXCLUDED_ENV_KEYS = frozenset(
    {
        "PWD",
        "OLDPWD",
        "SHLVL",
        "_",
        "RANDOM",
        "SECONDS",
        "LINENO",
        "BASHPID",
        "PPID",
        "UID",
        "EUID",
        "IFS",
        "OPTIND",
        "OPTARG",
        "EPOCHSECONDS",
        "EPOCHREALTIME",
        "SRANDOM",
        "HISTCMD",
        "SHELLOPTS",
        "BASHOPTS",
        "ZSH_SUBSHELL",
        "PIPESTATUS",
        "DATABASE_URL",
        "REDIS_URL",
        "PGPASSWORD",
        "MYSQL_PWD",
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "GOOGLE_API_KEY",
        "GEMINI_API_KEY",
        "AZURE_OPENAI_API_KEY",
        "AZURE_CLIENT_SECRET",
        "AZURE_CLIENT_CERTIFICATE_PATH",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "OPENAI_API_KEY",
        "NPM_TOKEN",
        "PYPI_API_TOKEN",
        "DOCKER_PASSWORD",
        "SSH_SIGNING_KEY",
        "SSH_PRIVATE_KEY",
        "PRIVATE_KEY",
        "BEARER_TOKEN",
        "SESSION_SECRET",
        "JWT_SECRET",
        "ENCRYPTION_KEY",
        "SIGNING_KEY",
        "MASTER_KEY",
        "CLIENT_SECRET",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "AWS_SECURITY_TOKEN",
        "AWS_ACCESS_KEY_ID",
        "AWS_BEARER_TOKEN_BEDROCK",
        "CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN",
        "NODE_REPL_AUTH_TOKEN",
        "CODEX_GUARDIAN_DECISIONS_API_KEY",
        "OPENAI_FEDERATION_RULE_ID",
        "OPENAI_IDENTITY_TOKEN_FILE",
        "OPENAI_WORKLOAD_IDENTITY_CONTEXT",
        "MINICODE_RUNTIME_TOKEN",
        "MINICODE_EMBEDDED_BROWSER_TOKEN",
        "MINICODE_EVAL_API_KEY",
        "MINICODE_AUDIT_API_KEY",
        "MINICODE_OAUTH_TOKEN",
        *(key.upper() for key in PROXY_ENV_KEYS),
    }
)
# Aligned with codex-rs/network-proxy/src/aws_sigv4.rs:235-277.
_AWS_SIGV4_DUMMY_SECRET = "codex-local-aws-secret"
_AWS_SIGV4_SNAPSHOT_ENV_KEYS: tuple[str, ...] = (
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_SECURITY_TOKEN",
    AWS_CA_BUNDLE_ENV_KEY,
)


def aws_sigv4_snapshot_env_keys(env: Mapping[str, str]) -> tuple[str, ...] | None:
    """Return AWS SigV4 env keys to exclude from snapshots when brokered/managed.

    Aligned with `codex-rs/network-proxy/src/aws_sigv4.rs:266-277`.
    """
    aws_ca_bundle = env.get(AWS_CA_BUNDLE_ENV_KEY)
    if env.get("AWS_SECRET_ACCESS_KEY") == _AWS_SIGV4_DUMMY_SECRET or (
        aws_ca_bundle is not None and is_managed_mitm_ca_trust_bundle_path(aws_ca_bundle)
    ):
        return _AWS_SIGV4_SNAPSHOT_ENV_KEYS
    return None
_EXCLUDED_ENV_PREFIXES = (
    "MINICODE_",
    "ANTIGRAVITY_",
    "CODEX_",
    "OPENAI_",
    "ANTHROPIC_",
    "AWS_SECRET",
    "AWS_SESSION_TOKEN",
    "AWS_ACCESS_KEY",
    "GOOGLE_API_KEY",
    "GEMINI_API_KEY",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "AZURE_CLIENT_SECRET",
    "DATABASE_URL",
    "REDIS_URL",
)
_EXCLUDED_ENV_SUFFIXES = (
    "_API_KEY",
    "_AUTH_TOKEN",
    "_ACCESS_TOKEN",
    "_REFRESH_TOKEN",
    "_ID_TOKEN",
    "_TOKEN",
    "_PASSWORD",
    "_PASSWD",
    "_CREDENTIAL",
    "_CREDENTIALS",
    "_SECRET",
    "_SECRET_KEY",
    "_PRIVATE_KEY",
    "_ACCESS_KEY",
    "_SIGNING_KEY",
    "_ENCRYPTION_KEY",
    "_MASTER_KEY",
    "_CONNECTION_STRING",
    "_DSN",
)
_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_SAFE_SESSION_ID_RE = re.compile(r"[^A-Za-z0-9._-]+")
_ENV_BEGIN = "__MINICODE_SNAPSHOT_ENV_BEGIN__"
_ENV_END = "__MINICODE_SNAPSHOT_ENV_END__"
_READONLY_BEGIN = "__MINICODE_SNAPSHOT_READONLY_BEGIN__"
_READONLY_END = "__MINICODE_SNAPSHOT_READONLY_END__"
_SUPPORTED_SHELL_KINDS = frozenset({"bash", "zsh", "sh"})
_DEFAULT_SNAPSHOT_RETENTION_SECONDS = 3 * 24 * 60 * 60
_ENV_DUMP_PY = (
    'import os,sys;'
    'sys.stdout.buffer.write(b"\\x00".join('
    'f"{k}={v}".encode("utf-8","surrogateescape") for k,v in os.environ.items()))'
)
_READONLY_ASSIGN_RE = re.compile(
    r"^(?:declare|typeset|readonly)(?:\s+-[A-Za-z0-9+]+)*\s+([A-Za-z_][A-Za-z0-9_]*)(?:=.*)?$"
)
_UNSAFE_REPLAY_SETOPTS = frozenset(
    {
        "interactive",
        "login",
        "monitor",
        "shinstdin",
        "stdin",
        "zle",
        "restricted",
        "privileged",
    }
)


def is_excluded_snapshot_env_key(key: str, value: str | None = None) -> bool:
    """Return True when an environment variable should never be captured."""
    if not key or not _ENV_NAME_RE.match(key):
        return True
    upper = key.upper()
    if key in _EXCLUDED_ENV_KEYS or upper in _EXCLUDED_ENV_KEYS:
        return True
    if any(upper.startswith(prefix) for prefix in _EXCLUDED_ENV_PREFIXES):
        return True
    if any(upper.endswith(suffix) for suffix in _EXCLUDED_ENV_SUFFIXES):
        return True
    if value is not None and is_managed_proxy_env_var(key, value):
        return True
    return False


def capture_shell_snapshot_script(
    shell_kind: str,
    *,
    python_executable: str | None = None,
) -> str:
    """Build a read-only POSIX shell script to export startup env, options, functions and aliases."""
    normalized_kind = str(shell_kind or "").strip().lower()
    py_dump = f"python3 -c {shlex.quote(_ENV_DUMP_PY)}"
    env_cmd = (
        f"{shlex.quote(python_executable)} -c {shlex.quote(_ENV_DUMP_PY)}"
        if python_executable
        else f"env -0 2>/dev/null || {py_dump} 2>/dev/null || true"
    )
    if normalized_kind == "zsh":
        readonly_cmd = "\n".join(
            (
                'for __mc_ro_name in ${(f)"$(typeset +x 2>/dev/null)"}; do',
                '  case "${(tP)__mc_ro_name}" in',
                '    *readonly*) printf \'%s\\n\' "$__mc_ro_name" ;;',
                "  esac",
                "done",
                "typeset +r 2>/dev/null || true",
            )
        )
        opts_cmd = "setopt 2>/dev/null | sed 's/^/setopt /' || true"
        fn_cmd = "functions 2>/dev/null || true"
        alias_cmd = "(\\setopt NO_RC_QUOTES 2>/dev/null; \\alias -L 2>/dev/null) || alias -L 2>/dev/null || true"
    elif normalized_kind == "bash":
        readonly_cmd = "readonly -p 2>/dev/null || true"
        opts_cmd = "\n".join(
            (
                "shopt -p 2>/dev/null || true",
                "set -o 2>/dev/null | awk '$2==\"on\"{printf \"set -o %s\\n\", $1}' || true",
            )
        )
        fn_cmd = "declare -f 2>/dev/null || true"
        alias_cmd = "\\alias -p 2>/dev/null || alias -p 2>/dev/null || true"
    else:
        readonly_cmd = "readonly -p 2>/dev/null || true"
        opts_cmd = "\n".join(
            (
                'if [ -n "${BASH_VERSINFO-}" ]; then shopt -p 2>/dev/null || true; fi',
                "if set -o >/dev/null 2>&1; then set -o | awk '$2==\"on\"{printf \"set -o %s\\n\", $1}'; fi",
            )
        )
        fn_cmd = (
            "if command -v typeset >/dev/null 2>&1; then typeset -f 2>/dev/null || true; "
            "elif command -v declare >/dev/null 2>&1; then declare -f 2>/dev/null || true; fi"
        )
        alias_cmd = "alias 2>/dev/null || true"

    return "\n".join(
        (
            f"printf '\\n{_ENV_BEGIN}\\n'",
            env_cmd,
            f"printf '\\n{_ENV_END}\\n'",
            f"printf '{_READONLY_BEGIN}\\n'",
            readonly_cmd,
            f"printf '\\n{_READONLY_END}\\n'",
            opts_cmd,
            fn_cmd,
            alias_cmd,
        )
    )


def _extract_readonly_keys(readonly_raw: bytes) -> set[str]:
    names: set[str] = set()
    for raw_line in readonly_raw.decode("utf-8", errors="replace").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        matched = _READONLY_ASSIGN_RE.match(line)
        if matched:
            names.add(matched.group(1))
            continue
        # Zsh `typeset +r` emits either bare names or attribute-prefixed names (`readonly -x NAME`).
        token = line.split()[-1].split("=", 1)[0]
        if _ENV_NAME_RE.match(token):
            names.add(token)
    return names


def _sanitize_replay_tail(tail_text: str) -> str:
    """Keep shell options/functions/aliases while dropping non-replayable interactive options."""
    cleaned: list[str] = []
    for line in tail_text.splitlines():
        stripped = line.strip()
        if stripped.startswith("setopt "):
            opt = stripped[len("setopt ") :].strip().lower().replace("_", "")
            if opt in _UNSAFE_REPLAY_SETOPTS:
                continue
            cleaned.append(f"{stripped} 2>/dev/null || true")
            continue
        if stripped.startswith("set -o "):
            opt = stripped[len("set -o ") :].strip().lower()
            if opt in _UNSAFE_REPLAY_SETOPTS:
                continue
            cleaned.append(f"{stripped} 2>/dev/null || true")
            continue
        if stripped.startswith("shopt "):
            cleaned.append(f"{stripped} 2>/dev/null || true")
            continue
        cleaned.append(line)
    return "\n".join(cleaned).strip()


def _format_snapshot_content(
    raw_bytes: bytes,
    *,
    shell_kind: str,
    env_policy: ShellEnvironmentPolicy | None = None,
) -> str:
    begin_marker = f"{_ENV_BEGIN}\n".encode("ascii")
    end_marker = f"\n{_ENV_END}\n".encode("ascii")
    begin_idx = raw_bytes.find(begin_marker)
    end_idx = (
        raw_bytes.find(end_marker, begin_idx + len(begin_marker))
        if begin_idx >= 0
        else -1
    )

    lines = ["# Snapshot file"]
    if shell_kind in {"bash", "sh"}:
        lines.append("# Unset all aliases to avoid conflicts with functions")
        lines.append("unalias -a 2>/dev/null || true")

    readonly_keys: set[str] = set()
    tail_bytes: bytes
    if begin_idx >= 0 and end_idx >= begin_idx + len(begin_marker):
        env_raw = raw_bytes[begin_idx + len(begin_marker) : end_idx]
        after_env = raw_bytes[end_idx + len(end_marker) :]
        ro_begin_marker = f"{_READONLY_BEGIN}\n".encode("ascii")
        ro_end_marker = f"\n{_READONLY_END}\n".encode("ascii")
        ro_begin = after_env.find(ro_begin_marker)
        ro_end = (
            after_env.find(ro_end_marker, ro_begin + len(ro_begin_marker))
            if ro_begin >= 0
            else -1
        )
        if ro_begin >= 0 and ro_end >= ro_begin + len(ro_begin_marker):
            readonly_keys = _extract_readonly_keys(
                after_env[ro_begin + len(ro_begin_marker) : ro_end]
            )
            tail_bytes = after_env[:ro_begin] + after_env[ro_end + len(ro_end_marker) :]
        else:
            tail_bytes = after_env

        raw_env: dict[str, str] = {}
        for entry in env_raw.split(b"\x00"):
            if b"=" not in entry:
                continue
            raw_key, raw_val = entry.split(b"=", 1)
            key = raw_key.decode("utf-8", errors="ignore")
            raw_env[key] = raw_val.decode("utf-8", errors="replace")

        brokered_dummy_keys = set(marked_credential_dummy_env_keys(raw_env))
        aws_snapshot_keys = set(aws_sigv4_snapshot_env_keys(raw_env) or ())
        captured_env: dict[str, str] = {}
        for key, value in raw_env.items():
            if (
                key in readonly_keys
                or key in brokered_dummy_keys
                or key in aws_snapshot_keys
                or is_excluded_snapshot_env_key(key, value)
            ):
                continue
            captured_env[key] = value

        if env_policy is not None:
            resolved_policy = ShellEnvironmentPolicy.from_mapping(env_policy)
            allowed_env = _apply_policy_to_mapping(
                captured_env,
                resolved_policy,
                include_set_values=False,
            )
            explicit_overrides = set(resolved_policy.set_values.keys())
            captured_env = {
                key: value
                for key, value in captured_env.items()
                if key in allowed_env and key not in explicit_overrides
            }

        for key, val in captured_env.items():
            lines.append(f"export {key}={shlex.quote(val)}")
        tail = _sanitize_replay_tail(tail_bytes.decode("utf-8", errors="replace"))
    else:
        tail = _sanitize_replay_tail(raw_bytes.decode("utf-8", errors="replace"))

    if tail:
        lines.append(tail)
    return "\n".join(lines) + "\n"


def prune_expired_shell_snapshots(
    snapshot_dir: Path,
    *,
    max_age_seconds: float = _DEFAULT_SNAPSHOT_RETENTION_SECONDS,
) -> int:
    """Remove expired `.sh` snapshot files from `snapshot_dir`."""
    if not snapshot_dir.is_dir():
        return 0
    cutoff = time.time() - max(0.0, float(max_age_seconds))
    removed = 0
    for item in snapshot_dir.iterdir():
        if item.suffix != ".sh" or not item.is_file():
            continue
        with suppress(OSError):
            if item.stat().st_mtime < cutoff:
                item.unlink(missing_ok=True)
                removed += 1
    return removed


async def _terminate_snapshot_process(proc: asyncio.subprocess.Process | None) -> None:
    if proc is None or proc.returncode is not None:
        return
    with anyio.CancelScope(shield=True):
        if os.name != "nt" and proc.pid:
            with suppress(ProcessLookupError, PermissionError, OSError):
                os.killpg(proc.pid, signal.SIGKILL)
        with suppress(Exception):
            proc.kill()
        with suppress(Exception):
            await asyncio.wait_for(proc.wait(), timeout=2.0)


async def capture_shell_snapshot(
    shell_program: str,
    shell_kind: str,
    *,
    snapshot_dir: Path,
    session_id: str,
    timeout_seconds: float = 10.0,
    cwd: str | Path | None = None,
    env_policy: ShellEnvironmentPolicy | None = None,
    base_env: Mapping[str, str] | None = None,
) -> Path | None:
    """Capture login shell state into an owner-only `.sh` file, or return None on failure."""
    normalized_kind = str(shell_kind or "").strip().lower()
    if normalized_kind not in _SUPPORTED_SHELL_KINDS or not shell_program:
        return None
    script = capture_shell_snapshot_script(normalized_kind, python_executable=sys.executable)
    spawn_env: dict[str, str] | None = None
    if base_env is not None:
        spawn_env = _apply_policy_to_mapping(
            base_env,
            env_policy or ShellEnvironmentPolicy(),
            include_set_values=True,
        )
    elif env_policy is not None:
        spawn_env = shell_subprocess_env(policy=env_policy)
    resolved_cwd = str(cwd) if cwd is not None else None
    shell_flag = "-lc" if normalized_kind in {"bash", "zsh"} else "-c"
    proc: asyncio.subprocess.Process | None = None
    try:
        proc = await asyncio.create_subprocess_exec(
            shell_program,
            shell_flag,
            script,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=resolved_cwd,
            env=spawn_env,
            start_new_session=(os.name != "nt"),
        )
        stdout, _stderr = await asyncio.wait_for(
            proc.communicate(),
            timeout=max(0.5, float(timeout_seconds)),
        )
    except asyncio.CancelledError:
        await _terminate_snapshot_process(proc)
        raise
    except Exception:
        await _terminate_snapshot_process(proc)
        return None
    if proc.returncode != 0:
        return None

    content = _format_snapshot_content(
        stdout or b"",
        shell_kind=normalized_kind,
        env_policy=env_policy,
    )
    safe_session = _SAFE_SESSION_ID_RE.sub("_", str(session_id or "session")).strip("._") or "session"
    snapshot_dir.mkdir(parents=True, exist_ok=True)
    target = snapshot_dir / f"{safe_session}_{normalized_kind}.sh"
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=snapshot_dir,
            prefix=f".{safe_session}_",
            suffix=".tmp",
            delete=False,
        ) as handle:
            tmp_path = Path(handle.name)
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, target)
    except Exception:
        if tmp_path is not None:
            with suppress(OSError):
                tmp_path.unlink(missing_ok=True)
        return None
    prune_expired_shell_snapshots(snapshot_dir)
    return target


def wrap_command_with_shell_snapshot(
    command: str,
    snapshot_path: str | Path,
    *,
    shell_kind: str = "bash",
) -> str:
    """Source a captured snapshot silently before executing `command`."""
    _ = shell_kind
    quoted = shlex.quote(str(snapshot_path))
    return f". {quoted} >/dev/null 2>&1 || true\n{command}"
