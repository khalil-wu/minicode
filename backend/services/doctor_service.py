"""Local structured Doctor health diagnostics for MiniCode.

Aligns 1:1 with Codex `codex-rs/app-server/src/request_processors/feedback_doctor_report.rs`
and `codex-rs/cli/src/doctor.rs`:
- Bounded 35s diagnostic budget producing redacted JSON (`codex-doctor-report.json`).
- Low-cardinality diagnostic tags (`doctor_overall_status`, `doctor_{ok,warning,fail}_count`,
  `doctor_{failed,warning}_checks`).
- Runnable directly as a CLI: `python -m backend.services.doctor_service --json --feedback [--cd <dir>]`.
"""
from __future__ import annotations

import argparse
import asyncio
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import logging
import os
from pathlib import Path
import platform
import sys
from typing import Any
from urllib.parse import urlsplit

from backend.async_cleanup import to_thread_cancel_safe
from backend import config as _backend_config
from backend.network.credential_broker import (
    AWS_CA_BUNDLE_ENV_KEY,
    BROKERED_CREDENTIALS_ENV_KEY,
    CUSTOM_CA_ENV_KEYS,
    PROXY_ACTIVE_ENV_KEY,
    PROXY_ATTRIBUTION_TOKEN_ENV_KEY,
    PROXY_ENV_KEYS,
    is_managed_proxy_env_var,
    marked_credential_dummy_env_keys,
    strip_managed_proxy_env,
)
from backend.secret_redaction import redact_json_secrets, redact_secrets
from backend.sqlite_recovery import quick_check_sqlite_readonly, recent_sqlite_recoveries

# Compatibility seams for tests that monkeypatch doctor_service.DATA_ROOT / STATE_ROOT.
# Leave unset (None) so production and config-isolated callers always resolve
# backend.config.DATA_ROOT / STATE_ROOT dynamically instead of freezing at import time.
DATA_ROOT: Path | None = None
STATE_ROOT: Path | None = None


def _data_root() -> Path:
    if DATA_ROOT is not None:
        return Path(DATA_ROOT)
    return Path(_backend_config.DATA_ROOT)


def _state_root() -> Path:
    if STATE_ROOT is not None:
        return Path(STATE_ROOT)
    return Path(_backend_config.STATE_ROOT)

logger = logging.getLogger(__name__)

DOCTOR_REPORT_ATTACHMENT_FILENAME = "codex-doctor-report.json"
DOCTOR_FEEDBACK_REPORT_TIMEOUT = 35.0
MAX_DOCTOR_TAG_VALUE_LEN = 256

# Align with codex-rs/network-proxy/src/proxy.rs:639-680 (superset of
# codex-rs/cli/src/doctor.rs:119-127 PROXY_ENV_VARS).
_PROXY_ENV_KEYS: tuple[str, ...] = PROXY_ENV_KEYS
_LEGACY_PROXY_ACTIVE_ENV_KEYS: tuple[str, ...] = (
    "CODEX_PROXY_ACTIVE",
    "MINICODE_PROXY_ACTIVE",
)
_SENSITIVE_PROXY_MARKER_KEYS: frozenset[str] = frozenset({
    BROKERED_CREDENTIALS_ENV_KEY,
    PROXY_ATTRIBUTION_TOKEN_ENV_KEY,
})
# Align with codex-rs/network-proxy/src/certs.rs:274-286 plus aws_sigv4.rs:236.
_CA_BUNDLE_ENV_KEYS: tuple[str, ...] = (*CUSTOM_CA_ENV_KEYS, AWS_CA_BUNDLE_ENV_KEY)


@dataclass(frozen=True)
class DoctorFeedbackReport:
    filename: str
    content_type: str
    buffer: bytes
    tags: dict[str, str]
    report: dict[str, Any]


def _truncate_tag_value(value: str) -> str:
    text = str(value or "")
    if len(text) <= MAX_DOCTOR_TAG_VALUE_LEN:
        return text
    return text[:MAX_DOCTOR_TAG_VALUE_LEN]


def _redact_proxy_url(raw: str) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    try:
        parsed = urlsplit(text)
        if parsed.username or parsed.password:
            host = parsed.hostname or ""
            port = f":{parsed.port}" if parsed.port else ""
            scheme = f"{parsed.scheme}://" if parsed.scheme else ""
            return f"{scheme}[REDACTED]@{host}{port}{parsed.path}"
    except ValueError:
        pass
    return redact_secrets(text)


def _check_config_layers(workspace_root: Path | None) -> dict[str, Any]:
    try:
        from backend.config import load_config_layer_stack

        stack = load_config_layer_stack(cwd=workspace_root)
        payload = stack.to_payload()
        warnings = [str(w) for w in (payload.get("startup_warnings") or []) if str(w).strip()]
        req_issues = [
            str(item.get("message") or item)
            for item in (payload.get("requirement_issues") or [])
            if item
        ]
        layer_count = len(payload.get("layers") or [])
        if req_issues:
            return {
                "id": "config_layers",
                "status": "warning",
                "summary": f"{len(req_issues)} requirement issue(s) across {layer_count} config layer(s)",
                "details": {"layerCount": layer_count, "warnings": warnings[:10], "requirementIssues": req_issues[:10]},
            }
        if warnings:
            return {
                "id": "config_layers",
                "status": "warning",
                "summary": f"{len(warnings)} startup warning(s) across {layer_count} config layer(s)",
                "details": {"layerCount": layer_count, "warnings": warnings[:10]},
            }
        return {
            "id": "config_layers",
            "status": "ok",
            "summary": f"Loaded {layer_count} config layer(s) cleanly",
            "details": {"layerCount": layer_count},
        }
    except Exception as exc:
        return {
            "id": "config_layers",
            "status": "fail",
            "summary": f"Failed to load config layer stack: {redact_secrets(str(exc))}",
        }


def _check_sqlite_databases(*, data_root: Path, state_root: Path) -> dict[str, Any]:
    db_targets = {
        "memories_1.sqlite3": data_root / "memory" / "memories_1.sqlite3",
        "agent_message_board_1.sqlite": state_root / "agent_message_board_1.sqlite",
        "swarm.sqlite3": data_root / "swarm" / "swarm.sqlite3",
    }
    results: dict[str, Any] = {}
    statuses: list[str] = []
    for label, db_path in db_targets.items():
        check = quick_check_sqlite_readonly(db_path)
        results[label] = check
        statuses.append(str(check.get("status") or "ok"))
    recoveries = recent_sqlite_recoveries()
    if "fail" in statuses:
        overall = "fail"
        summary = "One or more local SQLite runtime databases failed integrity check"
    elif "warning" in statuses or recoveries:
        overall = "warning"
        summary = (
            f"SQLite runtime databases checked with warnings ({len(recoveries)} recent auto-recovery event(s))"
        )
    else:
        overall = "ok"
        summary = "All local SQLite runtime databases passed integrity checks"
    return {
        "id": "sqlite_databases",
        "status": overall,
        "summary": summary,
        "details": {"databases": results, "recentRecoveries": recoveries},
    }


def _check_sandbox(workspace_root: Path | None) -> dict[str, Any]:
    try:
        from backend.sandbox.policy import SandboxPolicy
        from backend.sandbox.runner import SandboxRunner

        policy = SandboxPolicy.workspace_write(workspace_root=workspace_root or Path.cwd())
        capability = SandboxRunner(policy).capability(cwd=workspace_root or Path.cwd())
        if capability.available:
            return {
                "id": "sandbox",
                "status": "ok",
                "summary": f"OS sandbox available ({capability.backend})",
                "details": {"backend": capability.backend, "available": True},
            }
        return {
            "id": "sandbox",
            "status": "warning",
            "summary": f"OS sandbox unavailable: {capability.reason or 'unsupported on current platform'}",
            "details": {"backend": capability.backend, "available": False, "reason": capability.reason},
        }
    except Exception as exc:
        return {
            "id": "sandbox",
            "status": "warning",
            "summary": f"Could not probe OS sandbox capability: {redact_secrets(str(exc))}",
        }


def _check_network_proxy() -> dict[str, Any]:
    configured: dict[str, str] = {}
    env_snapshot = dict(os.environ)
    for key in _PROXY_ENV_KEYS:
        val = env_snapshot.get(key)
        if val is not None and val.strip():
            configured[key] = (
                "[REDACTED]"
                if key in _SENSITIVE_PROXY_MARKER_KEYS
                else _redact_proxy_url(val)
            )
    managed_active = bool(
        env_snapshot.get(PROXY_ACTIVE_ENV_KEY, "").strip()
        or any(env_snapshot.get(k, "").strip() for k in _LEGACY_PROXY_ACTIVE_ENV_KEYS)
    )
    brokered_dummy_keys = sorted(marked_credential_dummy_env_keys(env_snapshot))
    unmanaged_env = dict(env_snapshot)
    strip_managed_proxy_env(unmanaged_env)
    managed_env_var_count = len(env_snapshot) - len(unmanaged_env)
    ca_vars = {
        key: os.path.isfile(val)
        for key in _CA_BUNDLE_ENV_KEYS
        if (val := (env_snapshot.get(key) or "").strip())
    }
    ssl_cert_dir = (env_snapshot.get("SSL_CERT_DIR") or "").strip()
    if ssl_cert_dir:
        ca_vars["SSL_CERT_DIR"] = os.path.isdir(ssl_cert_dir)
    managed_ca_keys = sorted(
        key
        for key in _CA_BUNDLE_ENV_KEYS
        if (val := (env_snapshot.get(key) or "").strip())
        and is_managed_proxy_env_var(key, val)
    )
    missing_ca = [key for key, exists in ca_vars.items() if not exists]
    details: dict[str, Any] = {"proxyEnv": configured, "caBundles": ca_vars}
    if managed_active or brokered_dummy_keys or managed_ca_keys or managed_env_var_count:
        details["managedProxyActive"] = managed_active
        details["managedProxyVarCount"] = managed_env_var_count
    if brokered_dummy_keys:
        details["brokeredDummyEnvKeys"] = brokered_dummy_keys
    if managed_ca_keys:
        details["managedCaEnvKeys"] = managed_ca_keys
    if missing_ca:
        return {
            "id": "network_proxy",
            "status": "warning",
            "summary": f"Custom CA bundle path missing for: {', '.join(missing_ca)}",
            "details": details,
        }
    return {
        "id": "network_proxy",
        "status": "ok",
        "summary": (
            f"Proxy environment variables configured ({len(configured)})"
            if configured
            else "Direct network configuration (no proxy env vars)"
        ),
        "details": details,
    }


def _check_mcp_config(*, data_root: Path, workspace_root: Path | None) -> dict[str, Any]:
    candidates = [data_root / ".mcp.json"]
    if workspace_root is not None:
        candidates.append(workspace_root / ".minicode" / "mcp.json")
    server_count = 0
    invalid_files: list[str] = []
    for path in candidates:
        if not path.is_file():
            continue
        try:
            doc = json.loads(path.read_text(encoding="utf-8-sig"))
            if not isinstance(doc, dict):
                invalid_files.append(path.name)
                continue
            servers = doc.get("servers") or doc.get("mcpServers") or {}
            if isinstance(servers, dict):
                server_count += len(servers)
        except (OSError, ValueError):
            invalid_files.append(path.name)
    if invalid_files:
        return {
            "id": "mcp_config",
            "status": "warning",
            "summary": f"Malformed MCP config file(s): {', '.join(invalid_files)}",
            "details": {"serverCount": server_count, "invalidFiles": invalid_files},
        }
    return {
        "id": "mcp_config",
        "status": "ok",
        "summary": f"MCP configuration valid ({server_count} configured server(s))",
        "details": {"serverCount": server_count},
    }


def _check_workspace(workspace_root: Path | None) -> dict[str, Any]:
    if workspace_root is None:
        return {
            "id": "workspace",
            "status": "ok",
            "summary": "No explicit workspace path provided",
        }
    try:
        resolved = Path(workspace_root).expanduser()
        if not resolved.is_dir():
            return {
                "id": "workspace",
                "status": "warning",
                "summary": "Configured workspace directory does not exist",
            }
        is_git = (resolved / ".git").exists()
        return {
            "id": "workspace",
            "status": "ok",
            "summary": "Workspace directory accessible" + (" (git repository)" if is_git else ""),
            "details": {"isGitRepo": is_git},
        }
    except OSError as exc:
        return {
            "id": "workspace",
            "status": "fail",
            "summary": f"Workspace access error: {redact_secrets(str(exc))}",
        }


def doctor_report_tags(report: dict[str, Any]) -> dict[str, str]:
    """Derive low-cardinality diagnostic tags matching Codex `feedback_doctor_report.rs:121-173`."""
    tags: dict[str, str] = {}
    overall_status = report.get("overallStatus")
    if isinstance(overall_status, str) and overall_status:
        tags["doctor_overall_status"] = _truncate_tag_value(overall_status)

    ok_count = 0
    warning_count = 0
    fail_count = 0
    failed_checks: list[str] = []
    warning_checks: list[str] = []

    raw_checks = report.get("checks")
    check_iter = (
        raw_checks
        if isinstance(raw_checks, list)
        else list(raw_checks.values())
        if isinstance(raw_checks, dict)
        else []
    )
    for check in check_iter:
        if not isinstance(check, dict):
            continue
        status = check.get("status")
        check_id = str(check.get("id") or "unknown")
        if status == "ok":
            ok_count += 1
        elif status == "warning":
            warning_count += 1
            warning_checks.append(check_id)
        elif status == "fail":
            fail_count += 1
            failed_checks.append(check_id)

    tags["doctor_ok_count"] = str(ok_count)
    tags["doctor_warning_count"] = str(warning_count)
    tags["doctor_fail_count"] = str(fail_count)
    if failed_checks:
        tags["doctor_failed_checks"] = _truncate_tag_value(",".join(failed_checks))
    if warning_checks:
        tags["doctor_warning_checks"] = _truncate_tag_value(",".join(warning_checks))
    return tags


def build_doctor_report(
    *,
    workspace_root: Path | str | None = None,
    feedback: bool = False,
    data_root: Path | None = None,
    state_root: Path | None = None,
) -> dict[str, Any]:
    """Run all bounded local health checks and return a secret-redacted Doctor JSON report."""
    resolved_ws = Path(workspace_root).expanduser() if workspace_root else None
    effective_data_root = Path(data_root) if data_root is not None else _data_root()
    effective_state_root = Path(state_root) if state_root is not None else _state_root()

    checks = [
        _check_config_layers(resolved_ws),
        _check_sqlite_databases(data_root=effective_data_root, state_root=effective_state_root),
        _check_sandbox(resolved_ws),
        _check_network_proxy(),
        _check_mcp_config(data_root=effective_data_root, workspace_root=resolved_ws),
        _check_workspace(resolved_ws),
    ]
    statuses = {str(check.get("status") or "ok") for check in checks}
    if "fail" in statuses:
        overall_status = "fail"
    elif "warning" in statuses:
        overall_status = "warning"
    else:
        overall_status = "ok"

    raw_report: dict[str, Any] = {
        "schemaVersion": 1,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "feedbackMode": bool(feedback),
        "overallStatus": overall_status,
        "environment": {
            "platform": sys.platform,
            "os": platform.system(),
            "release": platform.release(),
            "machine": platform.machine(),
            "pythonVersion": platform.python_version(),
        },
        "checks": checks,
    }
    return redact_json_secrets(raw_report)


async def generate_doctor_feedback_report(
    *,
    workspace_root: Path | str | None = None,
    timeout_seconds: float = DOCTOR_FEEDBACK_REPORT_TIMEOUT,
    data_root: Path | None = None,
    state_root: Path | None = None,
) -> DoctorFeedbackReport | None:
    """Best-effort bounded doctor report for feedback archives (never blocks feedback save)."""
    try:
        async with asyncio.timeout(max(0.1, float(timeout_seconds))):
            report = await to_thread_cancel_safe(
                build_doctor_report,
                workspace_root=workspace_root,
                feedback=True,
                data_root=data_root,
                state_root=state_root,
            )
    except asyncio.CancelledError:
        raise
    except TimeoutError:
        logger.warning("Timed out running doctor report for feedback; skipping attachment")
        return None
    except Exception as exc:
        logger.warning("Failed to run doctor report for feedback; skipping attachment: %s", exc)
        return None

    pretty = (json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    return DoctorFeedbackReport(
        filename=DOCTOR_REPORT_ATTACHMENT_FILENAME,
        content_type="application/json",
        buffer=pretty,
        tags=doctor_report_tags(report),
        report=report,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="minicode doctor", description="Run local MiniCode health diagnostics.")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit structured JSON report.")
    parser.add_argument("--feedback", action="store_true", help="Format report for redacted feedback attachment.")
    parser.add_argument("--cd", dest="workspace", default=None, help="Workspace directory to inspect.")
    args = parser.parse_args(argv)
    report = build_doctor_report(workspace_root=args.workspace, feedback=args.feedback)
    if args.as_json:
        sys.stdout.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    else:
        sys.stdout.write(f"MiniCode Doctor overallStatus={report['overallStatus']}\n")
        for check in report["checks"]:
            sys.stdout.write(f"  [{check['status'].upper()}] {check['id']}: {check['summary']}\n")
    return 0 if report["overallStatus"] != "fail" else 1


if __name__ == "__main__":
    raise SystemExit(main())
