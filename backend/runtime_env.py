"""Environment helpers for subprocess boundaries."""
from __future__ import annotations

import asyncio
import logging
import os
import re
import shutil
import subprocess
import sys
from collections.abc import Mapping
from dataclasses import dataclass, field
from fnmatch import fnmatchcase
from pathlib import Path
from typing import Any


# App-owned Git capabilities select their repository from cwd, not launch
# context. Keep this rule shared with the sandbox and executor Git boundaries.
GIT_REPOSITORY_ENV = frozenset({
    "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_OBJECT_DIRECTORY", "GIT_CEILING_DIRECTORIES",
    "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_NO_REPLACE_OBJECTS",
    "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE",
    "GIT_CONFIG", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS",
})
# The executor Git capability already has a stricter config-prefix boundary.
GIT_EXECUTOR_ENV_PATTERNS = (*sorted(GIT_REPOSITORY_ENV), "GIT_CONFIG*")


def is_git_repository_env(name: str) -> bool:
    key = name.upper() if os.name == "nt" else name
    return key in GIT_REPOSITORY_ENV


def is_git_tool_env(name: str) -> bool:
    """Keep the model Git tool's existing stricter config-prefix policy."""
    key = name.upper() if os.name == "nt" else name
    return is_git_repository_env(key) or key.startswith("GIT_CONFIG_")


def powershell_executable(*, native_process: bool = False) -> str | None:
    """Select the first PowerShell the captured Windows process can own."""
    def candidates():
        yield shutil.which("pwsh")
        yield (str(Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "PowerShell/7/pwsh.exe")
            if os.name == "nt" else "/usr/local/bin/pwsh")
        yield shutil.which("powershell")
        if os.name == "nt":
            yield str(Path(os.environ.get("SYSTEMROOT", r"C:\Windows")) / "System32/WindowsPowerShell/v1.0/powershell.exe")

    for candidate in candidates():
        if not candidate or not Path(candidate).is_file():
            continue
        if native_process and os.name == "nt":
            if Path(candidate).suffix.casefold() != ".exe":
                continue
            # Store activation aliases (and their package targets) cannot be
            # launched suspended inside the native PTY/Job process owner.
            parts = Path(candidate).resolve().parts
            if any(part.casefold() == "windowsapps" and index + 1 < len(parts)
                   and (parts[index + 1].casefold().startswith("microsoft.powershell")
                        or parts[index + 1].casefold() in {"pwsh.exe", "powershell.exe"})
                   for index, part in enumerate(parts)):
                continue
        return candidate
    return None


def default_user_shell(*, native_process: bool = False) -> dict[str, str]:
    """Capture Source's host session shell independently of model metadata."""
    if os.name == "nt":
        path = powershell_executable(native_process=native_process)
        if path is not None:
            return {"name": "powershell", "path": path}
        return {"name": "cmd", "path": "cmd.exe"}
    import pwd

    user_path = pwd.getpwuid(os.getuid()).pw_shell
    user_name = Path(user_path).stem
    candidates = (user_name, "zsh", "bash") if sys.platform == "darwin" else (user_name, "bash", "zsh")
    for name in dict.fromkeys(candidates):
        if name not in {"bash", "zsh", "sh", "pwsh", "powershell", "cmd"}:
            continue
        if Path(user_path).stem == name and Path(user_path).is_file():
            path = user_path
        else:
            path = shutil.which(name)
            if path is None and name in {"bash", "zsh", "sh"} and Path("/bin", name).is_file():
                path = str(Path("/bin", name))
        if path is not None:
            return {"name": "powershell" if name in {"pwsh", "powershell"} else name, "path": path}
    return {"name": "sh", "path": "/bin/sh"}


def powershell_script(command: str, *, cwd: str | None = None) -> str:
    """Keep native exit codes and plain UTF-8 output on host and container pwsh."""
    location = "" if cwd is None else "Set-Location -LiteralPath '" + cwd.replace("'", "''") + "'; "
    return (
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
        "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
        "if ($null -ne $PSStyle) { $PSStyle.OutputRendering = 'PlainText' }; "
        "$ProgressPreference = 'SilentlyContinue'; "
        f"{location}$global:LASTEXITCODE = $null; {command}"
        "; $minicodeCommandSucceeded = $?; "
        "$minicodeNativeExit = $global:LASTEXITCODE; "
        "if ($null -ne $minicodeNativeExit) { exit $minicodeNativeExit } "
        "elseif ($minicodeCommandSucceeded) { exit 0 } else { exit 1 }"
    )

# MiniCode treats host-owned launch context as non-inheritable regardless of the
# user's shell-environment policy. MiniCode's own runtime bearer tokens are the
# same kind of runtime-owned capability and therefore share this boundary.
_NON_INHERITABLE_ENV_NAMES = frozenset(
    {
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
    }
)

_SENSITIVE_ENV_NAMES = frozenset(
    {
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
        "ANTHROPIC_BASE_URL",
    }
)

_SENSITIVE_ENV_SUFFIXES = (
    "_API_KEY",
    "_AUTH_TOKEN",
    "_ACCESS_TOKEN",
    "_TOKEN",
    "_PASSWORD",
    "_PASSWD",
    "_CREDENTIAL",
    "_CREDENTIALS",
    "_SECRET",
    "_SECRET_KEY",
)

_UNIX_CORE_ENV_NAMES = frozenset(
    {
        "PATH",
        "SHELL",
        "TMPDIR",
        "TEMP",
        "TMP",
        "HOME",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "LOGNAME",
        "USER",
    }
)

_WINDOWS_CORE_ENV_NAMES = frozenset(
    {
        "PATH",
        "PATHEXT",
        "SHELL",
        "COMSPEC",
        "SYSTEMROOT",
        "SYSTEMDRIVE",
        "USERNAME",
        "USERDOMAIN",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PROGRAMW6432",
        "PROGRAMDATA",
        "LOCALAPPDATA",
        "APPDATA",
        "TEMP",
        "TMP",
        "TMPDIR",
        "POWERSHELL",
        "PWSH",
    }
)

# MiniCode only enables this scrub set when its GitHub Actions wrapper marks
# the run as exposed to untrusted workflow content. GH_TOKEN/GITHUB_TOKEN are
# deliberately not included upstream because user tooling still needs them.
_MINICODE_GHA_SUBPROCESS_SCRUB = frozenset(
    {
        "ANTHROPIC_API_KEY",
        "MINICODE_OAUTH_TOKEN",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_FOUNDRY_API_KEY",
        "ANTHROPIC_CUSTOM_HEADERS",
        "OTEL_EXPORTER_OTLP_HEADERS",
        "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
        "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
        "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "AWS_BEARER_TOKEN_BEDROCK",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "AZURE_CLIENT_SECRET",
        "AZURE_CLIENT_CERTIFICATE_PATH",
        "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
        "ACTIONS_ID_TOKEN_REQUEST_URL",
        "ACTIONS_RUNTIME_TOKEN",
        "ACTIONS_RUNTIME_URL",
        "ALL_INPUTS",
        "OVERRIDE_GITHUB_TOKEN",
        "DEFAULT_WORKFLOW_TOKEN",
        "SSH_SIGNING_KEY",
    }
)

# Environment names that can change interpreter loading, shell startup, path
# resolution, or Git/SSH configuration.  They are never accepted as explicit
# user/model overrides.  A small inherited subset (PATH/PATHEXT/COMSPEC) is
# retained because removing it would make ordinary subprocess lookup fail;
# loader/startup/configuration variables are stripped at every subprocess
# boundary.
_UNSAFE_ENV_EXACT = {
    "PYTHONPATH",
    "PYTHONHOME",
    "PYTHONSTARTUP",
    "BASH_ENV",
    "ENV",
    "IFS",
    "PATH",
    "PATHEXT",
    "COMSPEC",
    "NODE_OPTIONS",
    "NODE_PATH",
    "GIT_SSH_COMMAND",
    "GIT_SSH",
    "SSH_ASKPASS",
    "JAVA_TOOL_OPTIONS",
    "_JAVA_OPTIONS",
    "PROMPT_COMMAND",
    "PS4",
    "RUBYOPT",
    "PERL5OPT",
}
_UNSAFE_ENV_PREFIXES = ("LD_", "DYLD_", "GIT_CONFIG_")


class ShellEnvironmentPolicyError(ValueError):
    """Raised when a MiniCode shell-environment policy is malformed."""


@dataclass(frozen=True)
class ShellEnvironmentPolicy:
    """MiniCode environment derivation for model-reachable shells.

    The ordering follows industry best practices for shell environment setup,
    ``shell_environment::populate_env`` implementation: inherit, default
    excludes, custom excludes, configured values, then include-only filters.
    """

    inherit: str = "all"
    ignore_default_excludes: bool = True
    exclude: tuple[str, ...] = ()
    set_values: Mapping[str, str] = field(default_factory=dict)
    include_only: tuple[str, ...] = ()
    use_profile: bool = False

    def __post_init__(self) -> None:
        inherit = str(self.inherit or "all").strip().lower()
        if inherit not in {"all", "core", "none"}:
            raise ShellEnvironmentPolicyError(
                "shell_environment_policy.inherit must be all, core, or none"
            )
        object.__setattr__(self, "inherit", inherit)
        object.__setattr__(self, "exclude", tuple(str(item) for item in self.exclude))
        object.__setattr__(
            self,
            "include_only",
            tuple(str(item) for item in self.include_only),
        )
        object.__setattr__(
            self,
            "set_values",
            _validated_env_mapping(self.set_values, reject_process_control=False),
        )

    @classmethod
    def from_mapping(
        cls,
        value: Mapping[str, Any] | "ShellEnvironmentPolicy" | None,
    ) -> "ShellEnvironmentPolicy":
        if value is None:
            return cls()
        if isinstance(value, cls):
            return value
        if not isinstance(value, Mapping):
            raise ShellEnvironmentPolicyError(
                "shell_environment_policy must be a table/object"
            )

        allowed_fields = {
            "inherit",
            "ignore_default_excludes",
            "exclude",
            "set",
            "include_only",
            "filters",
            "experimental_use_profile",
        }
        unknown = sorted(str(key) for key in value if str(key) not in allowed_fields)
        if unknown:
            raise ShellEnvironmentPolicyError(
                "unknown shell_environment_policy field(s): " + ", ".join(unknown)
            )

        inherit = value.get("inherit", "all")
        if not isinstance(inherit, str):
            raise ShellEnvironmentPolicyError(
                "shell_environment_policy.inherit must be a string"
            )
        ignore_default_excludes = value.get("ignore_default_excludes", True)
        if not isinstance(ignore_default_excludes, bool):
            raise ShellEnvironmentPolicyError(
                "shell_environment_policy.ignore_default_excludes must be a boolean"
            )
        use_profile = value.get("experimental_use_profile", False)
        if not isinstance(use_profile, bool):
            raise ShellEnvironmentPolicyError(
                "shell_environment_policy.experimental_use_profile must be a boolean"
            )

        filters = value.get("filters")
        if filters is not None and (
            "exclude" in value or "include_only" in value
        ):
            raise ShellEnvironmentPolicyError(
                "cannot mix shell_environment_policy.filters with exclude or include_only"
            )
        if filters is not None:
            if not isinstance(filters, Mapping):
                raise ShellEnvironmentPolicyError(
                    "shell_environment_policy.filters must be a table/object"
                )
            seen_patterns: set[str] = set()
            exclude_values: list[str] = []
            include_values: list[str] = []
            for raw_pattern, raw_action in filters.items():
                if not isinstance(raw_pattern, str) or not isinstance(raw_action, str):
                    raise ShellEnvironmentPolicyError(
                        "shell_environment_policy.filters must map string patterns to include or exclude"
                    )
                folded = raw_pattern.casefold()
                if folded in seen_patterns:
                    raise ShellEnvironmentPolicyError(
                        f"duplicate shell environment filter {raw_pattern!r} ignoring case"
                    )
                seen_patterns.add(folded)
                action = raw_action.strip().lower()
                if action == "exclude":
                    exclude_values.append(raw_pattern)
                elif action == "include":
                    include_values.append(raw_pattern)
                else:
                    raise ShellEnvironmentPolicyError(
                        f"shell environment filter {raw_pattern!r} must be include or exclude"
                    )
        else:
            exclude_values = list(
                _string_sequence(value.get("exclude"), "shell_environment_policy.exclude")
            )
            include_values = list(
                _string_sequence(
                    value.get("include_only"),
                    "shell_environment_policy.include_only",
                )
            )

        raw_set = value.get("set", {})
        if not isinstance(raw_set, Mapping):
            raise ShellEnvironmentPolicyError(
                "shell_environment_policy.set must be a table/object of string values"
            )
        return cls(
            inherit=inherit,
            ignore_default_excludes=ignore_default_excludes,
            exclude=tuple(exclude_values),
            set_values=raw_set,
            include_only=tuple(include_values),
            use_profile=use_profile,
        )


def vault_subprocess_env(scope: str) -> dict[str, str]:
    """Read user execution variables without publishing provider credentials."""
    from backend.vault import EnvVault

    return EnvVault().inject_into_env(scope)


def shell_subprocess_env(
    policy: Mapping[str, Any] | ShellEnvironmentPolicy | None = None,
    extra: Mapping[str, str] | None = None,
    *,
    allow_process_control_overrides: bool = False,
    vault_scope: str | None = None,
) -> dict[str, str]:
    """Build a MiniCode shell environment and apply launch overrides."""

    resolved = ShellEnvironmentPolicy.from_mapping(policy)
    inherited = list(os.environ.items())
    if resolved.inherit == "none":
        env: dict[str, str] = {}
    elif resolved.inherit == "core":
        core = _WINDOWS_CORE_ENV_NAMES if os.name == "nt" else _UNIX_CORE_ENV_NAMES
        env = {key: value for key, value in inherited if key.upper() in core}
    else:
        env = dict(inherited)

    if not resolved.ignore_default_excludes:
        env = {
            key: value
            for key, value in env.items()
            if not _matches_any_env_pattern(key, ("*KEY*", "*SECRET*", "*TOKEN*"))
        }
    if resolved.exclude:
        env = {
            key: value
            for key, value in env.items()
            if not _matches_any_env_pattern(key, resolved.exclude)
        }
    if vault_scope is not None:
        env.update(_validated_env_mapping(vault_subprocess_env(vault_scope), reject_process_control=True))
    env.update(resolved.set_values)
    if resolved.include_only:
        env = {
            key: value
            for key, value in env.items()
            if _matches_any_env_pattern(key, resolved.include_only)
        }

    if extra:
        env.update(
            _validated_env_mapping(
                extra,
                reject_process_control=not allow_process_control_overrides,
            )
        )
    _scrub_non_inheritable_env(env)
    _apply_minicode_actions_scrub(env)
    if os.name == "nt" and not _contains_env_name(env, "PATHEXT"):
        env["PATHEXT"] = ".COM;.EXE;.BAT;.CMD"
    return env


def mcp_subprocess_env(
    extra: Mapping[str, str] | None = None,
    *,
    inherited_names: tuple[str, ...] = (),
) -> dict[str, str]:
    """Build the local MiniCode MCP stdio environment.

    Local MCP servers inherit only the platform core plus explicitly named
    variables and literal config overrides. This is deliberately separate from
    the model shell policy and from MiniCode's full-inheritance hook boundary.
    """

    core = _WINDOWS_CORE_ENV_NAMES if os.name == "nt" else frozenset(
        {
            "HOME",
            "LOGNAME",
            "PATH",
            "SHELL",
            "USER",
            "__CF_USER_TEXT_ENCODING",
            "LANG",
            "LC_ALL",
            "TERM",
            "TMPDIR",
            "TZ",
        }
    )
    requested = {str(name).upper() for name in inherited_names if str(name)}
    env = {
        key: value
        for key, value in os.environ.items()
        if key.upper() in core or key.upper() in requested
    }
    if extra:
        env.update(_validated_env_mapping(extra, reject_process_control=False))
    _scrub_non_inheritable_env(env)
    _apply_minicode_actions_scrub(env)
    if os.name == "nt" and not _contains_env_name(env, "PATHEXT"):
        env["PATHEXT"] = ".COM;.EXE;.BAT;.CMD"
    return env


def sanitized_subprocess_env(
    extra: Mapping[str, str] | None = None,
    *,
    allow: set[str] | None = None,
) -> dict[str, str]:
    """Return an inherited environment without MiniCode/provider secrets.

    This is the host-subprocess boundary used by hooks, terminals, git, LSP,
    and helper commands. Model shell execution has its separate, configurable
    MiniCode ``shell_subprocess_env`` policy; this facade preserves
    MiniCode's stricter historical contract for ambient provider credentials.
    Explicit, validated ``extra`` values remain opt-in and are applied after
    inherited secrets are removed.
    """

    allowed = {str(name).upper() for name in (allow or set())}
    env = {
        key: value
        for key, value in shell_subprocess_env().items()
        if key.upper() in allowed or not _is_sensitive_env_name(key)
    }
    if extra:
        env.update(_validated_env_mapping(extra, reject_process_control=True))
    _scrub_non_inheritable_env(env)
    return env


def sanitize_env_overrides(extra: Mapping[str, str] | None) -> dict[str, str]:
    """Drop invalid or process-injection environment overrides.

    Configuration, preview launchers, terminal sessions, MCP children, and
    tool calls all eventually pass through this helper.  Invalid values are
    ignored rather than merged into a child environment; command-tool input
    validation still returns a user-facing error before invoking it.
    """

    return _validated_env_mapping(extra, reject_process_control=True, drop_invalid=True)


def sanitized_git_env(cwd: str | Path | None = None) -> dict[str, str]:
    """Return the inherited environment for app-owned Git subprocesses.

    Drop repository and command-config selectors so Git resolves the repo from
    cwd. User global/system config paths retain their inherited meaning.
    App-constructed overrides such as a snapshot index are added by the caller
    after this boundary. User shell commands keep their normal environment.
    Repo discovery may ascend (a workspace that is a subdirectory of a repo
    must find its enclosing repository) but stops at the user's home directory
    so a stray ~/.git never masquerades as the workspace repo.
    """
    env = {key: value for key, value in sanitized_subprocess_env().items()
           if not is_git_repository_env(key)}
    try:
        env["GIT_CEILING_DIRECTORIES"] = str(Path.home())
    except OSError:
        pass
    return env


def worktree_safe_git_prefix() -> tuple[str, ...]:
    """Git CLI flags that disable untrusted repo hooks, fsmonitor, attributes, and bare auto-discovery."""
    hooks_path = "NUL" if sys.platform == "win32" else "/dev/null"
    return (
        "git",
        "-c",
        "safe.bareRepository=explicit",
        "-c",
        f"core.hooksPath={hooks_path}",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "attr.tree=",
        "-c",
        "core.attributesFile=",
        "-c",
        "submodule.recurse=false",
    )


_GIT_FSMONITOR_DAEMON_CAPABLE_CACHE: dict[tuple[str, int, int], bool] = {}


def _git_binary_cache_key(path_env: str | None) -> tuple[str, int, int]:
    git_bin = shutil.which("git", path=path_env) or "git"
    try:
        st = Path(git_bin).resolve().stat()
        return (str(Path(git_bin).resolve()), int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return (git_bin, 0, 0)


def _git_null_hooks_path() -> str:
    return "NUL" if sys.platform == "win32" else "/dev/null"


def _parse_fsmonitor_raw_config(stdout: bytes | str) -> str | None:
    if isinstance(stdout, str):
        stdout = stdout.encode("utf-8", errors="surrogateescape")
    if not stdout.endswith(b"\x00"):
        return None
    raw = stdout[:-1]
    if b"\x00" in raw:
        return None
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return None


def _git_build_options_has_fsmonitor_daemon(stdout: bytes | str) -> bool:
    if isinstance(stdout, str):
        stdout = stdout.encode("utf-8", errors="surrogateescape")
    return any(line.strip() == b"feature: fsmonitor--daemon" for line in stdout.split(b"\n"))


async def detect_fsmonitor_override_async(
    cwd: str | Path,
    *,
    env: Mapping[str, str] | None = None,
    timeout: float = 5.0,
) -> str:
    """Codex `fsmonitor.rs` parity: preserve built-in fsmonitor--daemon only when configured true and supported."""
    from backend.subprocesses import communicate, spawn_exec

    probe_env = {
        **(dict(env) if env is not None else sanitized_git_env(cwd)),
        "LC_MESSAGES": "C",
        "LANGUAGE": "C",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_OPTIONAL_LOCKS": "0",
    }
    # Match codex-rs/git-utils/src/info.rs:394-398: metadata probe must NOT override
    # `core.fsmonitor` before querying it, otherwise `-c core.fsmonitor=false` shadows
    # the repository/global setting and permanently disables the built-in daemon.
    base_probe = (
        "git",
        "--no-optional-locks",
        "-c",
        "safe.bareRepository=explicit",
        "-c",
        f"core.hooksPath={_git_null_hooks_path()}",
    )

    async def _run_probe(*probe_args: str) -> bytes | None:
        try:
            proc = await spawn_exec(
                *base_probe,
                *probe_args,
                cwd=cwd,
                env=probe_env,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            out, _ = await communicate(proc, timeout=timeout)
        except Exception:
            return None
        return out if proc.returncode == 0 else None

    raw_bytes = await _run_probe("config", "--null", "--get", "core.fsmonitor")
    if raw_bytes is None:
        return "core.fsmonitor=false"
    raw_value = _parse_fsmonitor_raw_config(raw_bytes)
    if raw_value is None:
        return "core.fsmonitor=false"

    lowered = raw_value.lower()
    if lowered in {"true", "yes", "on"}:
        configured = True
    elif lowered in {"false", "no", "off"}:
        configured = False
    else:
        typed = await _run_probe(
            "config",
            "--null",
            "--type=bool",
            "--fixed-value",
            "--get",
            "core.fsmonitor",
            raw_value,
        )
        configured = typed == b"true\x00"
    if not configured:
        return "core.fsmonitor=false"

    cache_key = _git_binary_cache_key(probe_env.get("PATH"))
    capable = _GIT_FSMONITOR_DAEMON_CAPABLE_CACHE.get(cache_key)
    if capable is None:
        build_options = await _run_probe("version", "--build-options")
        capable = bool(build_options and _git_build_options_has_fsmonitor_daemon(build_options))
        _GIT_FSMONITOR_DAEMON_CAPABLE_CACHE[cache_key] = capable
    return "core.fsmonitor=true" if capable else "core.fsmonitor=false"


def detect_fsmonitor_override(
    cwd: str | Path,
    *,
    env: Mapping[str, str] | None = None,
    timeout: float = 2.0,
) -> str:
    """Synchronous mirror of `detect_fsmonitor_override_async` (codex-rs/git-utils/src/fsmonitor.rs)."""
    import subprocess

    probe_env = {
        **(dict(env) if env is not None else sanitized_git_env(cwd)),
        "LC_MESSAGES": "C",
        "LANGUAGE": "C",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_OPTIONAL_LOCKS": "0",
    }
    # Match codex-rs/git-utils/src/info.rs:394-398: metadata probe must NOT override
    # `core.fsmonitor` before querying it, otherwise `-c core.fsmonitor=false` shadows
    # the repository/global setting and permanently disables the built-in daemon.
    base_probe = (
        "git",
        "--no-optional-locks",
        "-c",
        "safe.bareRepository=explicit",
        "-c",
        f"core.hooksPath={_git_null_hooks_path()}",
    )

    def _run_probe(*probe_args: str) -> bytes | None:
        try:
            completed = subprocess.run(
                [*base_probe, *probe_args],
                cwd=cwd,
                env=probe_env,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=timeout,
                check=False,
            )
        except Exception:
            return None
        return completed.stdout if completed.returncode == 0 else None

    raw_bytes = _run_probe("config", "--null", "--get", "core.fsmonitor")
    if raw_bytes is None:
        return "core.fsmonitor=false"
    raw_value = _parse_fsmonitor_raw_config(raw_bytes)
    if raw_value is None:
        return "core.fsmonitor=false"

    lowered = raw_value.lower()
    if lowered in {"true", "yes", "on"}:
        configured = True
    elif lowered in {"false", "no", "off"}:
        configured = False
    else:
        typed = _run_probe(
            "config",
            "--null",
            "--type=bool",
            "--fixed-value",
            "--get",
            "core.fsmonitor",
            raw_value,
        )
        configured = typed == b"true\x00"
    if not configured:
        return "core.fsmonitor=false"

    cache_key = _git_binary_cache_key(probe_env.get("PATH"))
    capable = _GIT_FSMONITOR_DAEMON_CAPABLE_CACHE.get(cache_key)
    if capable is None:
        build_options = _run_probe("version", "--build-options")
        capable = bool(build_options and _git_build_options_has_fsmonitor_daemon(build_options))
        _GIT_FSMONITOR_DAEMON_CAPABLE_CACHE[cache_key] = capable
    return "core.fsmonitor=true" if capable else "core.fsmonitor=false"


def _git_config_param_entry(key: str, value: str) -> str:
    escaped_key = key.replace("'", "'\\''")
    escaped_value = value.replace("'", "'\\''")
    return f"'{escaped_key}={escaped_value}'"


_GIT_FILTER_SECTION_RE = re.compile(r'^\s*\[\s*filter\s+"((?:\\.|[^"\\])+)"\s*\]', re.IGNORECASE)
_GIT_INCLUDE_PATH_RE = re.compile(r'^\s*path\s*=\s*(.+?)\s*$', re.IGNORECASE)


def _discover_git_config_paths(repo_dir: Path) -> list[Path]:
    paths: list[Path] = []
    # Locate repository .git dir (directory or linked worktree gitfile) without spawning subprocesses.
    cursor = repo_dir.resolve()
    git_dir: Path | None = None
    for candidate in (cursor, *cursor.parents):
        dot_git = candidate / ".git"
        if dot_git.is_dir():
            git_dir = dot_git
            break
        if dot_git.is_file():
            try:
                raw = dot_git.read_text(encoding="utf-8", errors="ignore").strip()
            except OSError:
                break
            if raw.lower().startswith("gitdir:"):
                rel = raw.split(":", 1)[1].strip()
                resolved = Path(rel)
                if not resolved.is_absolute():
                    resolved = (candidate / resolved).resolve()
                git_dir = resolved
            break
    if git_dir is not None:
        local_cfg = git_dir / "config"
        if local_cfg.is_file():
            paths.append(local_cfg)
        common_file = git_dir / "commondir"
        if common_file.is_file():
            try:
                common_rel = common_file.read_text(encoding="utf-8", errors="ignore").strip()
                if common_rel:
                    common_dir = (git_dir / common_rel).resolve()
                    common_cfg = common_dir / "config"
                    if common_cfg.is_file() and common_cfg not in paths:
                        paths.append(common_cfg)
            except OSError:
                pass
    global_override = os.environ.get("GIT_CONFIG_GLOBAL", "").strip()
    if global_override:
        p = Path(global_override).expanduser()
        if p.is_file():
            paths.append(p)
    else:
        for candidate in (Path.home() / ".gitconfig", Path.home() / ".config" / "git" / "config"):
            if candidate.is_file():
                paths.append(candidate)
    if os.environ.get("GIT_CONFIG_NOSYSTEM", "").strip() not in {"1", "true", "yes"}:
        sys_override = os.environ.get("GIT_CONFIG_SYSTEM", "").strip()
        sys_cfg = Path(sys_override).expanduser() if sys_override else Path("/etc/gitconfig")
        if sys_cfg.is_file():
            paths.append(sys_cfg)
    return paths


def _configured_git_filter_names(cwd: str | Path | None) -> tuple[str, ...]:
    """Read configured Git [filter "<name>"] sections directly from config files without host subprocesses."""
    if not cwd:
        return ()
    repo_dir = Path(cwd)
    if not repo_dir.exists():
        return ()
    names: list[str] = []
    seen_names: set[str] = set()
    visited_files: set[Path] = set()
    queue = _discover_git_config_paths(repo_dir)
    while queue:
        cfg_path = queue.pop(0)
        try:
            resolved = cfg_path.resolve()
        except OSError:
            continue
        if resolved in visited_files or not resolved.is_file():
            continue
        visited_files.add(resolved)
        try:
            text = resolved.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        in_include = False
        for raw_line in text.splitlines():
            stripped = raw_line.strip()
            if not stripped or stripped.startswith(("#", ";")):
                continue
            if stripped.startswith("["):
                in_include = stripped.lower().startswith("[include")
                match = _GIT_FILTER_SECTION_RE.match(stripped)
                if match:
                    filter_name = match.group(1).replace(r'\"', '"').replace(r"\\", "\\").strip()
                    if filter_name and filter_name not in seen_names:
                        seen_names.add(filter_name)
                        names.append(filter_name)
                continue
            if in_include:
                inc = _GIT_INCLUDE_PATH_RE.match(stripped)
                if inc:
                    inc_raw = inc.group(1).strip().strip('"').strip("'")
                    if inc_raw:
                        inc_path = Path(inc_raw).expanduser()
                        if not inc_path.is_absolute():
                            inc_path = resolved.parent / inc_path
                        queue.append(inc_path)
    return tuple(names)


def worktree_safe_git_env(
    cwd: str | Path | None = None,
    *,
    disable_filters: bool = False,
) -> dict[str, str]:
    """Return hardened Git subprocess env for worktree creation and checkout."""
    env = sanitized_git_env(cwd)
    env["GIT_LFS_SKIP_SMUDGE"] = "1"
    env["GIT_TERMINAL_PROMPT"] = "0"
    if disable_filters:
        filter_names = _configured_git_filter_names(cwd)
        if filter_names:
            entries: list[str] = []
            for name in filter_names:
                entries.append(_git_config_param_entry(f"filter.{name}.process", ""))
                entries.append(_git_config_param_entry(f"filter.{name}.clean", ""))
                entries.append(_git_config_param_entry(f"filter.{name}.smudge", ""))
                entries.append(_git_config_param_entry(f"filter.{name}.required", "false"))
            existing = env.get("GIT_CONFIG_PARAMETERS", "").strip()
            combined = " ".join(part for part in (existing, " ".join(entries)) if part)
            if combined:
                env["GIT_CONFIG_PARAMETERS"] = combined
    return env


def is_unsafe_env_override_name(name: str) -> bool:
    normalized = str(name or "").upper()
    return normalized in _UNSAFE_ENV_EXACT or any(
        normalized.startswith(prefix) for prefix in _UNSAFE_ENV_PREFIXES
    )


def _is_sensitive_env_name(name: str) -> bool:
    normalized = str(name or "").upper()
    return (
        normalized in _SENSITIVE_ENV_NAMES
        or normalized.endswith(_SENSITIVE_ENV_SUFFIXES)
        or normalized.startswith((
            "OPENAI_API_KEY_", "ANTHROPIC_API_KEY_", "CUSTOM_API_KEY_",
            "MINICODE_OPENAI_IMAGE_API_KEY_", "MINICODE_ANTHROPIC_IMAGE_API_KEY_",
            "MINICODE_CUSTOM_IMAGE_API_KEY_",
        ))
    )


def _valid_env_name(name: str) -> bool:
    if not name or len(name) > 128:
        return False
    if not ("A" <= name[0] <= "Z" or "a" <= name[0] <= "z" or name[0] == "_"):
        return False
    return all(
        "A" <= char <= "Z"
        or "a" <= char <= "z"
        or "0" <= char <= "9"
        or char == "_"
        for char in name
    )


def _string_sequence(value: Any, field_name: str) -> tuple[str, ...]:
    if value is None:
        return ()
    if not isinstance(value, (list, tuple)) or any(
        not isinstance(item, str) for item in value
    ):
        raise ShellEnvironmentPolicyError(f"{field_name} must be an array of strings")
    return tuple(value)


def _validated_env_mapping(
    extra: Mapping[str, Any] | None,
    *,
    reject_process_control: bool,
    drop_invalid: bool = False,
) -> dict[str, str]:
    if not extra:
        return {}
    result: dict[str, str] = {}
    for raw_key, raw_value in extra.items():
        key = str(raw_key or "")
        invalid = not _valid_env_name(key) or (
            reject_process_control and is_unsafe_env_override_name(key)
        )
        if not isinstance(raw_value, str):
            invalid = True
            value = ""
        else:
            value = raw_value
            invalid = invalid or "\x00" in value or len(value) > 32_768
        if invalid:
            if drop_invalid:
                continue
            raise ShellEnvironmentPolicyError(
                f"Invalid environment variable override: {key[:128] or '<empty>'}"
            )
        result[key] = value
    return result


def _matches_any_env_pattern(name: str, patterns: tuple[str, ...]) -> bool:
    folded = name.casefold()
    return any(fnmatchcase(folded, pattern.casefold()) for pattern in patterns)


def _contains_env_name(env: Mapping[str, str], name: str) -> bool:
    return any(key.casefold() == name.casefold() for key in env)


def _scrub_non_inheritable_env(env: dict[str, str]) -> None:
    for key in tuple(env):
        if key.upper() in _NON_INHERITABLE_ENV_NAMES:
            env.pop(key, None)


def _env_truthy(value: str | None) -> bool:
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


def _apply_minicode_actions_scrub(env: dict[str, str]) -> None:
    if not _env_truthy(os.environ.get("MINICODE_SUBPROCESS_ENV_SCRUB")):
        return
    blocked = {
        *(_MINICODE_GHA_SUBPROCESS_SCRUB),
        *(f"INPUT_{name}" for name in _MINICODE_GHA_SUBPROCESS_SCRUB),
    }
    for key in tuple(env):
        if key.upper() in blocked:
            env.pop(key, None)


_console_utf8_configured = False


def ensure_utf8_console_logging(level: int = logging.INFO) -> None:
    """Force UTF-8 stdout/stderr and a UTF-8 log handler. Idempotent.

    On Windows the default console codepage (e.g. cp936) garbles the Chinese log
    messages this codebase emits, even though the underlying strings are valid
    UTF-8. Reconfiguring the streams to UTF-8 fixes the display without touching
    any data. Safe to call once at process startup.
    """
    global _console_utf8_configured
    if _console_utf8_configured:
        return
    _console_utf8_configured = True

    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except (ValueError, OSError):
                pass

    root = logging.getLogger()
    # Only install our own handler when nothing else has — otherwise we would
    # double-log alongside a pre-existing handler (e.g. rich/uvicorn). The
    # stream reconfigure above is what actually fixes mojibake; an existing
    # handler writing to the now-UTF-8 stream renders Chinese correctly too.
    if not root.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(
            logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
        )
        root.addHandler(handler)
    if root.level == logging.NOTSET or root.level > level:
        root.setLevel(level)
