"""Pre-main process hardening mirroring Codex `codex-rs/process-hardening`.

Applies defense-in-depth hardening to long-lived backend/host daemons holding
API keys, OAuth tokens, and runtime/control secrets in memory:
- Linux/Android: ``prctl(PR_SET_DUMPABLE, 0)``, ``RLIMIT_CORE = (0, 0)``, scrub ``LD_*``.
- macOS: ``ptrace(PT_DENY_ATTACH)`` (when not debugging/testing), ``RLIMIT_CORE = (0, 0)``,
  scrub ``DYLD_*`` and ``LD_*``.
- BSD: ``RLIMIT_CORE = (0, 0)``, scrub ``LD_*``.
- Windows: no-op placeholder (mirrors Codex).
"""

from __future__ import annotations

import ctypes
import logging
import os
import sys
from typing import Any, MutableMapping

logger = logging.getLogger(__name__)

_PR_SET_DUMPABLE = 4
_PT_DENY_ATTACH = 31

_HARDENED = False


def _is_truthy_env(name: str) -> bool:
    return str(os.environ.get(name) or "").strip().lower() in {"1", "true", "yes", "on"}


def _should_allow_debugger(allow_debugger: bool | None) -> bool:
    if allow_debugger is not None:
        return bool(allow_debugger)
    return (
        _is_truthy_env("MINICODE_ALLOW_DEBUGGER")
        or bool(os.environ.get("PYTEST_CURRENT_TEST"))
        or sys.gettrace() is not None
    )


def remove_env_vars_with_prefix(
    prefix: str | bytes,
    *,
    environ: MutableMapping[Any, Any] | None = None,
) -> list[str]:
    """Remove environment variables whose name starts with `prefix` (handles non-UTF-8 keys on POSIX)."""
    prefix_bytes = prefix.encode("utf-8") if isinstance(prefix, str) else bytes(prefix)
    prefix_str = prefix if isinstance(prefix, str) else prefix.decode("utf-8", errors="surrogateescape")
    removed: list[str] = []

    if environ is not None:
        keys_to_remove = []
        for key in list(environ.keys()):
            if isinstance(key, bytes):
                if key.startswith(prefix_bytes):
                    keys_to_remove.append(key)
            elif isinstance(key, str):
                if os.fsencode(key).startswith(prefix_bytes) or key.startswith(prefix_str):
                    keys_to_remove.append(key)
        for key in keys_to_remove:
            environ.pop(key, None)
            removed.append(key.decode("utf-8", errors="replace") if isinstance(key, bytes) else str(key))
        return removed

    if os.name == "posix" and hasattr(os, "environb"):
        raw_keys = [k for k in list(os.environb.keys()) if k.startswith(prefix_bytes)]
        for raw_key in raw_keys:
            os.environb.pop(raw_key, None)
            removed.append(raw_key.decode("utf-8", errors="replace"))
        return removed

    keys_to_remove = [k for k in list(os.environ.keys()) if k.startswith(prefix_str)]
    for key in keys_to_remove:
        os.environ.pop(key, None)
        removed.append(key)
    return removed


def set_core_file_size_limit_to_zero() -> bool:
    """Disable core dumps by setting `RLIMIT_CORE` to `(0, 0)` on POSIX."""
    if os.name != "posix":
        return False
    try:
        import resource
    except ImportError:
        return False
    try:
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        return True
    except (OSError, ValueError) as exc:
        try:
            _soft, hard = resource.getrlimit(resource.RLIMIT_CORE)
            resource.setrlimit(resource.RLIMIT_CORE, (0, hard))
            return True
        except (OSError, ValueError):
            logger.warning("Failed to set RLIMIT_CORE to 0: %s", exc)
            return False


def disable_process_dumping(*, allow_debugger: bool | None = None) -> bool:
    """Prevent same-user ptrace attach and core dumping on Linux/macOS."""
    platform = sys.platform.lower()
    if platform.startswith("linux"):
        try:
            libc = ctypes.CDLL(None, use_errno=True)
            prctl = libc.prctl
            prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]
            prctl.restype = ctypes.c_int
            ret = prctl(_PR_SET_DUMPABLE, 0, 0, 0, 0)
            if ret != 0:
                err = ctypes.get_errno()
                logger.warning("prctl(PR_SET_DUMPABLE, 0) failed with errno=%d", err)
                return False
            return True
        except Exception as exc:
            logger.warning("Failed to invoke prctl(PR_SET_DUMPABLE, 0): %s", exc)
            return False

    if platform == "darwin":
        if _should_allow_debugger(allow_debugger):
            return False
        try:
            libc = ctypes.CDLL(None, use_errno=True)
            ptrace = libc.ptrace
            ptrace.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
            ptrace.restype = ctypes.c_int
            ret = ptrace(_PT_DENY_ATTACH, 0, None, 0)
            if ret == -1:
                err = ctypes.get_errno()
                logger.warning("ptrace(PT_DENY_ATTACH) failed with errno=%d", err)
                return False
            return True
        except Exception as exc:
            logger.warning("Failed to invoke ptrace(PT_DENY_ATTACH): %s", exc)
            return False

    return False


def pre_main_hardening(
    *,
    allow_debugger: bool | None = None,
    force: bool = False,
) -> dict[str, Any]:
    """Run Codex-aligned process hardening once at daemon startup."""
    global _HARDENED
    if _HARDENED and not force:
        return {"already_hardened": True, "platform": sys.platform}

    platform = sys.platform.lower()
    result: dict[str, Any] = {
        "platform": platform,
        "core_limit_zero": False,
        "dumping_disabled": False,
        "removed_env_vars": [],
    }
    if platform.startswith("linux"):
        result["dumping_disabled"] = disable_process_dumping(allow_debugger=allow_debugger)
        result["core_limit_zero"] = set_core_file_size_limit_to_zero()
        result["removed_env_vars"] = remove_env_vars_with_prefix("LD_")
    elif platform == "darwin":
        result["dumping_disabled"] = disable_process_dumping(allow_debugger=allow_debugger)
        result["core_limit_zero"] = set_core_file_size_limit_to_zero()
        removed = remove_env_vars_with_prefix("DYLD_")
        removed.extend(remove_env_vars_with_prefix("LD_"))
        result["removed_env_vars"] = removed
    elif any(platform.startswith(bsd) for bsd in ("freebsd", "openbsd", "netbsd")):
        result["core_limit_zero"] = set_core_file_size_limit_to_zero()
        result["removed_env_vars"] = remove_env_vars_with_prefix("LD_")

    _HARDENED = True
    return result
