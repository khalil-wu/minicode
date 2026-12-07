"""Runtime authentication helpers for REST and WebSocket endpoints."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time

from fastapi import Request, WebSocket

RUNTIME_TOKEN_ENV = "MINICODE_RUNTIME_TOKEN"
WORKSPACE_RAW_TOKEN_TTL_SECONDS = 300
SKILL_ASSET_TOKEN_TTL_SECONDS = 300
PLUGIN_ASSET_TOKEN_TTL_SECONDS = 300
ATTACHMENT_ASSET_TOKEN_TTL_SECONDS = 300
ARTIFACT_ASSET_TOKEN_TTL_SECONDS = 300
# The renderer mints these tokens with its own clock; allow that much drift
# past the TTL before a token's lifetime counts as forged.
TOKEN_CLOCK_SKEW_SECONDS = 60


def _runtime_token() -> str:
    return os.environ.get(RUNTIME_TOKEN_ENV, "").strip()


def _runtime_token_configured() -> bool:
    return bool(_runtime_token())


def _constant_time_equal(left: str, right: str) -> bool:
    return hmac.compare_digest(left.encode("utf-8"), right.encode("utf-8"))


_READONLY_ASSET_METHODS = frozenset({"GET", "HEAD"})


def _canonical_asset_hmac(kind: str, fields: list[str | int], secret: str) -> str:
    """Compute an unambiguous JSON-array HMAC digest over variable-length fields."""
    payload = json.dumps([kind, *fields], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    digest = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def _strict_query_param(
    request: Request,
    name: str,
    *,
    required: bool = True,
) -> str | None:
    """Return an exact query parameter without strip-drift vs downstream handlers."""
    values = request.query_params.getlist(name)
    if len(values) > 1:
        return None
    raw = values[0] if values else None
    if raw is None:
        return None if required else ""
    if raw != raw.strip():
        return None
    if required and not raw:
        return None
    return raw


def _legacy_fields_colon_free(*values: str) -> bool:
    return all(":" not in value for value in values)


def _legacy_root_colon_safe(value: str) -> bool:
    """Allow colon-free roots or a single Windows drive-letter prefix (e.g. C:\\repo)."""
    if ":" not in value:
        return True
    return (
        len(value) >= 3
        and value[0].isascii()
        and value[0].isalpha()
        and value[1] == ":"
        and value[2] in ("\\", "/")
        and ":" not in value[2:]
    )


def _signed_token_parts(token: str, ttl_seconds: int) -> tuple[int, str] | None:
    """Split ``expires_at.signature``, rejecting expired or over-long lifetimes."""
    expires_at_text, separator, signature = token.partition(".")
    if not separator or not signature:
        return None
    try:
        expires_at = int(expires_at_text)
    except ValueError:
        return None
    now = int(time.time())
    if expires_at < now or expires_at > now + ttl_seconds + TOKEN_CLOCK_SKEW_SECONDS:
        return None
    return expires_at, signature


def _request_runtime_token(request: Request) -> str:
    token = request.headers.get("x-minicode-token", "").strip()
    if token:
        return token
    auth = request.headers.get("authorization", "").strip()
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return ""


def _is_runtime_authorized(request: Request) -> bool:
    expected = _runtime_token()
    if not expected:
        # Keep tokenless desktop development usable locally, but never expose
        # runtime APIs (including settings and replay) to the LAN by default.
        client_host = str(request.client.host if request.client else "").strip().lower()
        if client_host not in {"127.0.0.1", "::1", "localhost", "testclient", "testserver"}:
            return False
        # Loopback alone cannot tell the local UI from any web page the user
        # visits: a text/plain POST skips preflight and runs the handler even
        # though CORS hides the response. Apply the WebSocket Origin allowlist.
        from backend.main import _websocket_origin_allowed

        return _websocket_origin_allowed(request)
    supplied = _request_runtime_token(request)
    return bool(supplied) and _constant_time_equal(supplied, expected)


def _websocket_protocol_runtime_token(websocket: WebSocket) -> str:
    header = websocket.headers.get("sec-websocket-protocol", "")
    for raw_protocol in header.split(","):
        protocol = raw_protocol.strip()
        if not protocol.startswith("minicode-token."):
            continue
        encoded = protocol.removeprefix("minicode-token.").strip()
        if not encoded:
            continue
        try:
            padded = encoded + ("=" * (-len(encoded) % 4))
            return base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
        except Exception:
            return ""
    return ""


def _websocket_accept_subprotocol(websocket: WebSocket) -> str | None:
    """Return the safe app subprotocol to echo during accept, if requested.

    The token-bearing protocol is intentionally not echoed. It is only a
    browser-compatible transport for the runtime token.
    """
    header = websocket.headers.get("sec-websocket-protocol", "")
    for raw_protocol in header.split(","):
        if raw_protocol.strip() == "minicode":
            return "minicode"
    return None


def _websocket_runtime_token(websocket: WebSocket) -> str:
    # Browser WebSocket API cannot set custom headers, so browser clients pass
    # the runtime token through a Sec-WebSocket-Protocol entry so it does not
    # appear in the URL.
    return (
        websocket.headers.get("x-minicode-token", "")
        or _websocket_protocol_runtime_token(websocket)
    ).strip()


def _is_websocket_authorized(websocket: WebSocket) -> bool:
    expected = _runtime_token()
    if not expected:
        client_host = str(websocket.client.host if websocket.client else "").strip().lower()
        return client_host in {"127.0.0.1", "::1", "localhost", "testclient", "testserver"}
    supplied = _websocket_runtime_token(websocket)
    return bool(supplied) and _constant_time_equal(supplied, expected)


def _workspace_raw_token_signature(path: str, workspace_root: str, expires_at: int, secret: str, *, session_id: str = "", conversation_id: str = "", environment_id: str = "") -> str:
    payload = (f"workspace_raw:v3:{session_id}:{conversation_id}:{environment_id}:{workspace_root}:{path}:{expires_at}"
        if session_id or conversation_id or environment_id else f"workspace_raw:v2:{workspace_root}:{path}:{expires_at}").encode("utf-8")
    digest = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def _workspace_raw_canonical_signature(path: str, workspace_root: str, expires_at: int, secret: str, *, session_id: str = "", conversation_id: str = "", environment_id: str = "") -> str:
    return _canonical_asset_hmac(
        "workspace_raw:v4",
        [session_id, conversation_id, environment_id, workspace_root, path, expires_at],
        secret,
    )


def _is_workspace_raw_request(request: Request) -> bool:
    path = request.scope.get("path", "")
    return path in {"/api/workspace/raw", "/api/v1/workspace/raw"}


def _is_workspace_raw_token_authorized(request: Request) -> bool:
    secret = _runtime_token()
    if (
        not secret
        or request.method not in _READONLY_ASSET_METHODS
        or not _is_workspace_raw_request(request)
    ):
        return False
    raw_token = _strict_query_param(request, "raw_token")
    raw_path = _strict_query_param(request, "path")
    workspace_root = _strict_query_param(request, "workspace_root")
    session_id = _strict_query_param(request, "session_id", required=False)
    conversation_id = _strict_query_param(request, "conversation_id", required=False)
    environment_id = _strict_query_param(request, "environment_id", required=False)
    if (
        raw_token is None
        or raw_path is None
        or workspace_root is None
        or session_id is None
        or conversation_id is None
        or environment_id is None
    ):
        return False
    parts = _signed_token_parts(raw_token, WORKSPACE_RAW_TOKEN_TTL_SECONDS)
    if parts is None:
        return False
    expires_at, supplied_signature = parts
    canonical = _workspace_raw_canonical_signature(
        raw_path,
        workspace_root,
        expires_at,
        secret,
        session_id=session_id,
        conversation_id=conversation_id,
        environment_id=environment_id,
    )
    if _constant_time_equal(supplied_signature, canonical):
        return True
    if not (
        _legacy_fields_colon_free(session_id, conversation_id, environment_id, raw_path)
        and _legacy_root_colon_safe(workspace_root)
    ):
        return False
    expected_signature = _workspace_raw_token_signature(
        raw_path,
        workspace_root,
        expires_at,
        secret,
        session_id=session_id,
        conversation_id=conversation_id,
        environment_id=environment_id,
    )
    return _constant_time_equal(supplied_signature, expected_signature)


def _workspace_browser_raw_token_signature(
    session_id: str,
    conversation_id: str,
    execution_cwd: str,
    path: str,
    expires_at: int,
    secret: str,
    environment_id: str = "",
) -> str:
    payload = (f"browser_raw:v2:{session_id}:{conversation_id}:{environment_id}:{execution_cwd}:{path}:{expires_at}"
        if environment_id else f"browser_raw:v1:{session_id}:{conversation_id}:{execution_cwd}:{path}:{expires_at}").encode("utf-8")
    digest = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def _workspace_browser_raw_canonical_signature(
    session_id: str,
    conversation_id: str,
    execution_cwd: str,
    path: str,
    expires_at: int,
    secret: str,
    environment_id: str = "",
) -> str:
    return _canonical_asset_hmac(
        "browser_raw:v3",
        [session_id, conversation_id, environment_id, execution_cwd, path, expires_at],
        secret,
    )


def _is_workspace_browser_raw_token_authorized(request: Request) -> bool:
    secret = _runtime_token()
    route = request.scope.get("path", "")
    if (
        not secret
        or request.method not in _READONLY_ASSET_METHODS
        or route not in {"/api/workspace/browser-raw", "/api/v1/workspace/browser-raw"}
    ):
        return False
    raw_token = _strict_query_param(request, "raw_token")
    session_id = _strict_query_param(request, "session_id")
    conversation_id = _strict_query_param(request, "conversation_id")
    execution_cwd = _strict_query_param(request, "execution_cwd")
    path = _strict_query_param(request, "path")
    environment_id = _strict_query_param(request, "environment_id", required=False)
    if (
        raw_token is None
        or session_id is None
        or conversation_id is None
        or execution_cwd is None
        or path is None
        or environment_id is None
    ):
        return False
    parts = _signed_token_parts(raw_token, WORKSPACE_RAW_TOKEN_TTL_SECONDS)
    if parts is None:
        return False
    expires_at, supplied_signature = parts
    canonical = _workspace_browser_raw_canonical_signature(
        session_id,
        conversation_id,
        execution_cwd,
        path,
        expires_at,
        secret,
        environment_id=environment_id,
    )
    if _constant_time_equal(supplied_signature, canonical):
        return True
    if not (
        _legacy_fields_colon_free(session_id, conversation_id, environment_id, path)
        and _legacy_root_colon_safe(execution_cwd)
    ):
        return False
    expected = _workspace_browser_raw_token_signature(
        session_id,
        conversation_id,
        execution_cwd,
        path,
        expires_at,
        secret,
        environment_id=environment_id,
    )
    return _constant_time_equal(supplied_signature, expected)


def _skill_asset_token_signature(skill_path: str, variant: str, expires_at: int, secret: str) -> str:
    payload = f"skill_asset:v1:{skill_path}:{variant}:{expires_at}".encode("utf-8")
    digest = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def _skill_asset_v2_signature(skill_path: str, variant: str, expires_at: int, secret: str) -> str:
    return _canonical_asset_hmac("skill_asset:v2", [skill_path, variant, expires_at], secret)


def _skill_asset_canonical_signature(
    skill_path: str,
    variant: str,
    expires_at: int,
    secret: str,
    *,
    workspace_root: str = "",
) -> str:
    return _canonical_asset_hmac(
        "skill_asset:v3",
        [workspace_root, skill_path, variant, expires_at],
        secret,
    )


def _is_skill_asset_request(request: Request) -> bool:
    path = request.scope.get("path", "")
    return path in {"/api/skills/asset", "/api/v1/skills/asset"}


def _is_skill_asset_token_authorized(request: Request) -> bool:
    secret = _runtime_token()
    if (
        not secret
        or request.method not in _READONLY_ASSET_METHODS
        or not _is_skill_asset_request(request)
    ):
        return False
    asset_token = _strict_query_param(request, "asset_token")
    skill_path = _strict_query_param(request, "skill_path")
    variant = _strict_query_param(request, "variant")
    workspace_root = _strict_query_param(request, "workspace_root", required=False)
    if (
        asset_token is None
        or skill_path is None
        or variant is None
        or workspace_root is None
        or variant not in {"small", "large"}
    ):
        return False
    parts = _signed_token_parts(asset_token, SKILL_ASSET_TOKEN_TTL_SECONDS)
    if parts is None:
        return False
    expires_at, supplied_signature = parts
    canonical = _skill_asset_canonical_signature(
        skill_path,
        variant,
        expires_at,
        secret,
        workspace_root=workspace_root,
    )
    if _constant_time_equal(supplied_signature, canonical):
        return True
    # Workspace-scoped requests must carry a workspace_root-bound v3 signature;
    # legacy unbound v2/v1 tokens cannot be replayed against another workspace.
    if workspace_root:
        return False
    v2_signature = _skill_asset_v2_signature(skill_path, variant, expires_at, secret)
    if _constant_time_equal(supplied_signature, v2_signature):
        return True
    if not (_legacy_root_colon_safe(skill_path) and _legacy_fields_colon_free(variant)):
        return False
    expected_signature = _skill_asset_token_signature(skill_path, variant, expires_at, secret)
    return _constant_time_equal(supplied_signature, expected_signature)


def _plugin_asset_token_signature(plugin_path: str, variant: str, expires_at: int, secret: str) -> str:
    payload = f"plugin_asset:v1:{plugin_path}:{variant}:{expires_at}".encode("utf-8")
    digest = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def _plugin_asset_v2_signature(plugin_path: str, variant: str, expires_at: int, secret: str) -> str:
    return _canonical_asset_hmac("plugin_asset:v2", [plugin_path, variant, expires_at], secret)


def _plugin_asset_canonical_signature(
    plugin_path: str,
    variant: str,
    expires_at: int,
    secret: str,
    *,
    workspace_root: str = "",
) -> str:
    return _canonical_asset_hmac(
        "plugin_asset:v3",
        [workspace_root, plugin_path, variant, expires_at],
        secret,
    )


def _is_plugin_asset_token_authorized(request: Request) -> bool:
    secret = _runtime_token()
    path = request.scope.get("path", "")
    if (
        not secret
        or request.method not in _READONLY_ASSET_METHODS
        or path not in {"/api/plugins/asset", "/api/v1/plugins/asset"}
    ):
        return False
    asset_token = _strict_query_param(request, "asset_token")
    plugin_path = _strict_query_param(request, "plugin_path")
    variant = _strict_query_param(request, "variant")
    workspace_root = _strict_query_param(request, "workspace_root", required=False)
    if (
        asset_token is None
        or plugin_path is None
        or variant is None
        or workspace_root is None
        or variant not in {"composer", "logo", "logo-dark"}
    ):
        return False
    parts = _signed_token_parts(asset_token, PLUGIN_ASSET_TOKEN_TTL_SECONDS)
    if parts is None:
        return False
    expires_at, supplied_signature = parts
    canonical = _plugin_asset_canonical_signature(
        plugin_path,
        variant,
        expires_at,
        secret,
        workspace_root=workspace_root,
    )
    if _constant_time_equal(supplied_signature, canonical):
        return True
    # Workspace-scoped requests must carry a workspace_root-bound v3 signature;
    # legacy unbound v2/v1 tokens cannot be replayed against another workspace.
    if workspace_root:
        return False
    v2_signature = _plugin_asset_v2_signature(plugin_path, variant, expires_at, secret)
    if _constant_time_equal(supplied_signature, v2_signature):
        return True
    if not (_legacy_root_colon_safe(plugin_path) and _legacy_fields_colon_free(variant)):
        return False
    expected_signature = _plugin_asset_token_signature(plugin_path, variant, expires_at, secret)
    return _constant_time_equal(supplied_signature, expected_signature)


def _attachment_asset_token_signature(
    artifact_id: str,
    session_id: str,
    conversation_id: str,
    expires_at: int,
    secret: str,
) -> str:
    payload = (
        f"attachment_raw:v2:{session_id}:{conversation_id}:{artifact_id}:{expires_at}"
    ).encode("utf-8")
    digest = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def _attachment_asset_canonical_signature(
    artifact_id: str,
    session_id: str,
    conversation_id: str,
    expires_at: int,
    secret: str,
) -> str:
    return _canonical_asset_hmac(
        "attachment_raw:v3",
        [session_id, conversation_id, artifact_id, expires_at],
        secret,
    )


def _is_attachment_asset_token_authorized(request: Request) -> bool:
    secret = _runtime_token()
    path = request.scope.get("path", "")
    if (
        not secret
        or request.method not in _READONLY_ASSET_METHODS
        or path not in {"/api/attachments/raw", "/api/v1/attachments/raw"}
    ):
        return False
    asset_token = _strict_query_param(request, "asset_token")
    artifact_id = _strict_query_param(request, "artifact_id")
    session_id = _strict_query_param(request, "session_id")
    conversation_id = _strict_query_param(request, "conversation_id")
    if (
        asset_token is None
        or artifact_id is None
        or session_id is None
        or conversation_id is None
    ):
        return False
    parts = _signed_token_parts(asset_token, ATTACHMENT_ASSET_TOKEN_TTL_SECONDS)
    if parts is None:
        return False
    expires_at, supplied_signature = parts
    canonical = _attachment_asset_canonical_signature(
        artifact_id,
        session_id,
        conversation_id,
        expires_at,
        secret,
    )
    if _constant_time_equal(supplied_signature, canonical):
        return True
    if not _legacy_fields_colon_free(session_id, conversation_id, artifact_id):
        return False
    expected_signature = _attachment_asset_token_signature(
        artifact_id,
        session_id,
        conversation_id,
        expires_at,
        secret,
    )
    return _constant_time_equal(supplied_signature, expected_signature)


def _artifact_asset_token_signature(
    artifact_id: str,
    session_id: str,
    conversation_id: str,
    expires_at: int,
    secret: str,
) -> str:
    return _canonical_asset_hmac(
        "artifact_raw:v2",
        [session_id, conversation_id, artifact_id, expires_at],
        secret,
    )


def _artifact_asset_legacy_token_signature(
    artifact_id: str,
    session_id: str,
    conversation_id: str,
    expires_at: int,
    secret: str,
) -> str:
    payload = (
        f"artifact_raw:v1:{session_id}:{conversation_id}:{artifact_id}:{expires_at}"
    ).encode("utf-8")
    digest = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def _build_artifact_asset_token(
    artifact_id: str,
    session_id: str,
    conversation_id: str,
    *,
    now: int | None = None,
) -> str:
    secret = _runtime_token()
    if not secret:
        return ""
    current_time = int(time.time() if now is None else now)
    expires_at = current_time + ARTIFACT_ASSET_TOKEN_TTL_SECONDS
    signature = _artifact_asset_token_signature(
        artifact_id,
        session_id,
        conversation_id,
        expires_at,
        secret,
    )
    return f"{expires_at}.{signature}"


def _is_artifact_asset_token_authorized(request: Request) -> bool:
    secret = _runtime_token()
    path = request.scope.get("path", "")
    if (
        not secret
        or request.method not in _READONLY_ASSET_METHODS
        or path not in {"/api/artifacts/raw", "/api/v1/artifacts/raw"}
    ):
        return False
    asset_token = _strict_query_param(request, "asset_token")
    artifact_id = _strict_query_param(request, "artifact_id")
    session_id = _strict_query_param(request, "session_id")
    conversation_id = _strict_query_param(request, "conversation_id")
    if (
        asset_token is None
        or artifact_id is None
        or session_id is None
        or conversation_id is None
    ):
        return False
    parts = _signed_token_parts(asset_token, ARTIFACT_ASSET_TOKEN_TTL_SECONDS)
    if parts is None:
        return False
    expires_at, supplied_signature = parts
    expected_signature = _artifact_asset_token_signature(
        artifact_id,
        session_id,
        conversation_id,
        expires_at,
        secret,
    )
    if _constant_time_equal(supplied_signature, expected_signature):
        return True
    if not _legacy_fields_colon_free(session_id, conversation_id, artifact_id):
        return False
    legacy_signature = _artifact_asset_legacy_token_signature(
        artifact_id,
        session_id,
        conversation_id,
        expires_at,
        secret,
    )
    return _constant_time_equal(supplied_signature, legacy_signature)
