"""Connector auth elicitation helpers (1:1 port of `codex-rs/codex-mcp/src/auth_elicitation.rs`).

This module owns protocol-neutral auth elicitation parsing and payload shaping.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

MCP_TOOL_CODEX_APPS_META_KEY = "_codex_apps"
CONNECTOR_AUTH_FAILURE_META_KEY = "connector_auth_failure"
CONNECTOR_AUTH_FAILURE_IS_AUTH_FAILURE_KEY = "is_auth_failure"
CONNECTOR_AUTH_FAILURE_AUTH_REASON_KEY = "auth_reason"
CONNECTOR_AUTH_FAILURE_CONNECTOR_ID_KEY = "connector_id"
CONNECTOR_AUTH_FAILURE_LINK_ID_KEY = "link_id"
CONNECTOR_AUTH_FAILURE_ERROR_CODE_KEY = "error_code"
CONNECTOR_AUTH_FAILURE_ERROR_HTTP_STATUS_CODE_KEY = "error_http_status_code"
CONNECTOR_AUTH_FAILURE_ERROR_ACTION_KEY = "error_action"

CODEX_APPS_MCP_SERVER_NAME = "codex_apps"
_DEFAULT_CONNECTOR_INSTALL_BASE_URL = "https://chatgpt.com/apps"


@dataclass(frozen=True)
class CodexAppsConnectorAuthFailure:
    connector_id: str
    connector_name: str
    install_url: str
    auth_reason: str | None = None
    link_id: str | None = None
    error_code: str | None = None
    error_http_status_code: int | None = None
    error_action: str | None = None


@dataclass(frozen=True)
class CodexAppsAuthElicitation:
    meta: dict[str, Any]
    message: str
    url: str
    elicitation_id: str


@dataclass(frozen=True)
class CodexAppsAuthElicitationPlan:
    auth_failure: CodexAppsConnectorAuthFailure
    elicitation: CodexAppsAuthElicitation


def connector_install_url(connector_name: str, connector_id: str) -> str:
    """Build standard connector installation/authorization URL."""
    clean_id = str(connector_id or "").strip()
    clean_name = str(connector_name or "").strip() or clean_id
    slug = "-".join(
        part
        for part in "".join(
            ch.lower() if ch.isalnum() else "-" for ch in clean_name
        ).split("-")
        if part
    ) or "app"
    return f"{_DEFAULT_CONNECTOR_INSTALL_BASE_URL}/{quote(slug, safe='')}/{quote(clean_id, safe='')}"


def _string_auth_failure_field(
    auth_failure: Mapping[str, Any],
    key: str,
) -> str | None:
    raw = auth_failure.get(key)
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    return cleaned or None


def _connector_auth_failure_metadata(
    result: Any,
    connector_id: str,
) -> Mapping[str, Any] | None:
    is_error = (
        result.get("isError") if isinstance(result, Mapping) else getattr(result, "is_error", False)
    )
    if is_error is not True:
        return None
    raw_meta = (
        (result.get("_meta") if "_meta" in result else result.get("meta"))
        if isinstance(result, Mapping)
        else getattr(result, "meta", None)
    )
    if not isinstance(raw_meta, Mapping):
        return None
    codex_apps = raw_meta.get(MCP_TOOL_CODEX_APPS_META_KEY)
    if not isinstance(codex_apps, Mapping):
        return None
    auth_failure = codex_apps.get(CONNECTOR_AUTH_FAILURE_META_KEY)
    if not isinstance(auth_failure, Mapping):
        return None
    if auth_failure.get(CONNECTOR_AUTH_FAILURE_IS_AUTH_FAILURE_KEY) is not True:
        return None
    auth_connector_id = _string_auth_failure_field(
        auth_failure,
        CONNECTOR_AUTH_FAILURE_CONNECTOR_ID_KEY,
    )
    if auth_connector_id is not None and auth_connector_id != connector_id:
        return None
    return auth_failure


def connector_auth_failure_from_tool_result(
    result: Any,
    *,
    connector_id: str | None,
    connector_name: str | None = None,
    install_url: str | None = None,
) -> CodexAppsConnectorAuthFailure | None:
    clean_id = str(connector_id or "").strip()
    if not clean_id:
        return None
    auth_failure = _connector_auth_failure_metadata(result, clean_id)
    if auth_failure is None:
        return None
    clean_name = str(connector_name or "").strip() or clean_id
    resolved_url = (
        str(install_url or "").strip()
        or _string_auth_failure_field(auth_failure, "install_url")
        or connector_install_url(clean_name, clean_id)
    )
    if not resolved_url:
        return None
    raw_status = auth_failure.get(CONNECTOR_AUTH_FAILURE_ERROR_HTTP_STATUS_CODE_KEY)
    http_status = (
        int(raw_status)
        if isinstance(raw_status, int) and not isinstance(raw_status, bool)
        else None
    )
    return CodexAppsConnectorAuthFailure(
        connector_id=clean_id,
        connector_name=clean_name,
        install_url=resolved_url,
        auth_reason=_string_auth_failure_field(auth_failure, CONNECTOR_AUTH_FAILURE_AUTH_REASON_KEY),
        link_id=_string_auth_failure_field(auth_failure, CONNECTOR_AUTH_FAILURE_LINK_ID_KEY),
        error_code=_string_auth_failure_field(auth_failure, CONNECTOR_AUTH_FAILURE_ERROR_CODE_KEY),
        error_http_status_code=http_status,
        error_action=_string_auth_failure_field(auth_failure, CONNECTOR_AUTH_FAILURE_ERROR_ACTION_KEY),
    )


def is_connector_auth_failure_from_tool_result(
    result: Any,
    connector_id: str | None,
) -> bool:
    clean_id = str(connector_id or "").strip()
    if not clean_id:
        return False
    return _connector_auth_failure_metadata(result, clean_id) is not None


def auth_elicitation_id(call_id: str) -> str:
    return f"codex_apps_auth_{call_id}"


def auth_elicitation_message(auth_failure: CodexAppsConnectorAuthFailure) -> str:
    reason = auth_failure.auth_reason
    if reason == "oauth_upgrade_required":
        return f"Reconnect {auth_failure.connector_name} on ChatGPT to grant the permissions needed for this request."
    if reason == "reauthentication_required":
        return f"Reconnect {auth_failure.connector_name} on ChatGPT to restore access for this request."
    if reason == "missing_link":
        return f"Sign in to {auth_failure.connector_name} on ChatGPT to use it in Codex."
    return f"Sign in to {auth_failure.connector_name} on ChatGPT to continue."


def build_auth_elicitation(
    call_id: str,
    auth_failure: CodexAppsConnectorAuthFailure,
) -> CodexAppsAuthElicitation:
    failure_meta: dict[str, Any] = {
        CONNECTOR_AUTH_FAILURE_IS_AUTH_FAILURE_KEY: True,
        CONNECTOR_AUTH_FAILURE_CONNECTOR_ID_KEY: auth_failure.connector_id,
        "connector_name": auth_failure.connector_name,
        "install_url": auth_failure.install_url,
    }
    if auth_failure.auth_reason is not None:
        failure_meta[CONNECTOR_AUTH_FAILURE_AUTH_REASON_KEY] = auth_failure.auth_reason
    if auth_failure.link_id is not None:
        failure_meta[CONNECTOR_AUTH_FAILURE_LINK_ID_KEY] = auth_failure.link_id
    if auth_failure.error_code is not None:
        failure_meta[CONNECTOR_AUTH_FAILURE_ERROR_CODE_KEY] = auth_failure.error_code
    if auth_failure.error_http_status_code is not None:
        failure_meta[CONNECTOR_AUTH_FAILURE_ERROR_HTTP_STATUS_CODE_KEY] = (
            auth_failure.error_http_status_code
        )
    if auth_failure.error_action is not None:
        failure_meta[CONNECTOR_AUTH_FAILURE_ERROR_ACTION_KEY] = auth_failure.error_action
    return CodexAppsAuthElicitation(
        meta={
            MCP_TOOL_CODEX_APPS_META_KEY: {
                CONNECTOR_AUTH_FAILURE_META_KEY: failure_meta,
            }
        },
        message=auth_elicitation_message(auth_failure),
        url=auth_failure.install_url,
        elicitation_id=auth_elicitation_id(call_id),
    )


def build_auth_elicitation_plan(
    call_id: str,
    result: Any,
    *,
    connector_id: str | None,
    connector_name: str | None = None,
    install_url: str | None = None,
) -> CodexAppsAuthElicitationPlan | None:
    auth_failure = connector_auth_failure_from_tool_result(
        result,
        connector_id=connector_id,
        connector_name=connector_name,
        install_url=install_url,
    )
    if auth_failure is None:
        return None
    return CodexAppsAuthElicitationPlan(
        auth_failure=auth_failure,
        elicitation=build_auth_elicitation(call_id, auth_failure),
    )


def auth_elicitation_completed_payload(
    auth_failure: CodexAppsConnectorAuthFailure,
    meta: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "content": [
            {
                "type": "text",
                "text": (
                    f"Authentication for {auth_failure.connector_name} was requested and accepted. "
                    "Retry this tool call now."
                ),
            }
        ],
        "structuredContent": None,
        "isError": True,
        "_meta": dict(meta) if isinstance(meta, Mapping) else {},
    }


def should_attempt_auth_elicitation(
    *,
    server_name: str,
    feature_flags: Any = None,
    approval_policy: Any = None,
) -> bool:
    """Return True when Feature::AuthElicitation and approval policy allow URL auth elicitation."""
    if server_name != CODEX_APPS_MCP_SERVER_NAME:
        return False
    enabled = True
    if feature_flags is not None:
        checker = getattr(feature_flags, "enabled", None)
        if callable(checker):
            enabled = bool(checker("auth_elicitation", True))
        elif isinstance(feature_flags, Mapping):
            enabled = bool(feature_flags.get("auth_elicitation", True))
    if not enabled:
        return False
    if isinstance(approval_policy, str):
        if approval_policy.strip().lower() == "never":
            return False
    elif isinstance(approval_policy, Mapping):
        if str(approval_policy.get("mode") or "").strip().lower() == "never":
            return False
        granular = approval_policy.get("granular")
        if isinstance(granular, Mapping) and granular.get("mcp_elicitations") is False:
            return False
        if approval_policy.get("mcp_elicitations") is False:
            return False
    elif approval_policy is not None:
        allows = getattr(approval_policy, "allows_mcp_elicitations", None)
        if callable(allows) and not allows():
            return False
    return True
