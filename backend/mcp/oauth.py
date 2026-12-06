"""OAuth 2.1 + PKCE support for HTTP MCP servers (MCP authorization spec).

Holds MiniCode's OAuth token model and per-server token persistence plus the
SDK ``OAuthClientProvider`` assembly. The on-the-wire flow itself (PKCE,
authorization URL, token endpoint calls, refresh grants) is delegated to the
official MCP SDK. This module owns the loopback callback; the manager returns
the real URL and the desktop opens it. The SDK milestones remain testable with
a local authorization server.

The on-the-wire integration (Authorization header, 401 → refresh + retry) is in
``mcp.client.MCPClient``.
"""

from __future__ import annotations

from backend.async_cleanup import to_thread_cancel_safe

import base64
import hashlib
import json
import logging
import math
import os
import time
import asyncio
from collections.abc import Callable, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit, urlunsplit

import httpx
from filelock import AsyncFileLock, FileLock
from mcp.client.auth import OAuthClientProvider as SDKOAuthClientProvider
from mcp.client.auth.utils import extract_field_from_www_auth
from mcp.shared._httpx_utils import _AUTH_REDIRECT_LIMIT, next_request_within_origin

from backend.atomic_io import atomic_write_text, file_mutation_locks
from backend.security.credential_backend import load_credential_backend

logger = logging.getLogger(__name__)


class MCPTokenStoreError(RuntimeError):
    """An existing MCP credential or its legacy file cannot be read or committed."""


class MCPAuthenticationRequired(ConnectionError):
    """A remote MCP server requires an explicit user-initiated OAuth login."""

    mcp_auth_required = True
    mcp_auth_expired = False

    def __init__(self, authorization_url: str = "") -> None:
        super().__init__("Authentication required; sign in from the Connectors settings.")
        self.authorization_url = authorization_url


def _url_origin(url: str) -> tuple[str, str, int] | None:
    parsed = urlsplit(url)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if scheme not in {"http", "https"} or not host:
        return None
    try:
        port = parsed.port
    except ValueError:
        return None
    effective_port = port if port is not None else (443 if scheme == "https" else 80)
    return (scheme, host, effective_port)


def _metadata_issuer(metadata: Any) -> str | None:
    if metadata is None:
        return None
    raw = getattr(metadata, "issuer", None)
    if raw is None and isinstance(metadata, Mapping):
        raw = metadata.get("issuer")
    cleaned = str(raw).strip() if raw is not None else ""
    return cleaned or None


def _metadata_supports_iss_param(metadata: Any) -> bool:
    if metadata is None:
        return False
    extra = getattr(metadata, "model_extra", None)
    if isinstance(extra, Mapping) and "authorization_response_iss_parameter_supported" in extra:
        return extra.get("authorization_response_iss_parameter_supported") is True
    if isinstance(metadata, Mapping):
        return metadata.get("authorization_response_iss_parameter_supported") is True
    return getattr(metadata, "authorization_response_iss_parameter_supported", False) is True


def _origin_ascii(origin: tuple[str, str, int]) -> str:
    scheme, host, port = origin
    host_str = f"[{host}]" if ":" in host else host
    default_port = 443 if scheme == "https" else 80
    if port == default_port:
        return f"{scheme}://{host_str}"
    return f"{scheme}://{host_str}:{port}"


def validate_authorization_server_endpoints(metadata: Any) -> None:
    """Reject non-HTTP(S) authorization endpoints or endpoints unbound to their issuer (1:1 with issuer_binding.rs)."""
    if metadata is None:
        return
    raw_auth = getattr(metadata, "authorization_endpoint", None)
    if raw_auth is None and isinstance(metadata, Mapping):
        raw_auth = metadata.get("authorization_endpoint")
    if not raw_auth:
        return
    auth_endpoint = str(raw_auth).strip()
    auth_origin = _url_origin(auth_endpoint)
    if auth_origin is None:
        raise ValueError("OAuth authorization endpoint must use HTTP or HTTPS with a valid host")

    issuer = _metadata_issuer(metadata)
    issuer_origin: tuple[str, str, int] | None = None
    if issuer is not None:
        issuer_origin = _url_origin(issuer)
        if issuer_origin is None:
            raise ValueError("OAuth authorization server issuer must be a valid HTTP(S) URL")

    if _metadata_supports_iss_param(metadata):
        if issuer is None:
            raise ValueError("OAuth issuer-bound callbacks require an authorization server issuer")
        return

    raw_token = getattr(metadata, "token_endpoint", None)
    if raw_token is None and isinstance(metadata, Mapping):
        raw_token = metadata.get("token_endpoint")
    if not raw_token:
        return
    token_origin = _url_origin(str(raw_token).strip())
    if token_origin is None:
        raise ValueError("OAuth token endpoint must be a valid HTTP(S) URL")

    if issuer_origin is not None and issuer is not None:
        if auth_origin == issuer_origin or auth_origin == token_origin:
            return
        compat_tuple = (issuer, _origin_ascii(auth_origin), _origin_ascii(token_origin))
        if compat_tuple in {
            ("https://mcp.mercadopago.com/mcp", "https://auth.mercadopago.com", "https://mcp.mercadopago.com"),
            ("https://agent.robinhood.com/mcp/trading", "https://robinhood.com", "https://api.robinhood.com"),
        }:
            return
        raise ValueError(
            "OAuth authorization endpoint origin does not match the authorization server origin without issuer-bound callbacks"
        )

    if token_origin != auth_origin:
        raise ValueError(
            "OAuth token endpoint origin does not match the authorization server origin without issuer-bound callbacks"
        )


def validate_refresh_token_issuer(
    metadata: Any,
    stored_issuer: str | None,
    *,
    has_refresh_token: bool,
    server_name: str = "",
) -> None:
    """Verify stored refresh token remains bound to its original issuer (1:1 with issuer_binding.rs)."""
    if not has_refresh_token:
        return
    current_issuer = _metadata_issuer(metadata)
    if stored_issuer is None and current_issuer is None:
        return
    if stored_issuer is None:
        raise MCPAuthenticationRequired()
    if current_issuer is None or current_issuer != stored_issuer:
        logger.warning(
            "OAuth authorization server issuer mismatch for server %s (stored=%r current=%r); re-authorization required",
            server_name,
            stored_issuer,
            current_issuer,
        )
        raise MCPAuthenticationRequired()


def callback_id_from_server_url(server_url: str) -> str:
    """Derive Codex-parity per-server callback ID from the complete MCP URL minus fragment."""
    parsed = urlsplit(server_url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError(f"invalid MCP server URL {server_url!r}")
    normalized = urlunsplit((parsed.scheme, parsed.netloc, parsed.path, parsed.query, ""))
    return base64.urlsafe_b64encode(
        hashlib.sha256(normalized.encode("utf-8")).digest()[:9]
    ).decode("ascii").rstrip("=")


def append_callback_id_to_redirect_uri(redirect_uri: str, callback_id: str) -> str:
    """Append a server-specific callback ID path segment unless already present (1:1 with oauth_callback.rs)."""
    parsed = urlsplit(str(redirect_uri or "").strip())
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
        raise ValueError(f"invalid redirect URI {redirect_uri!r}")
    segments = [seg for seg in parsed.path.split("/") if seg]
    if segments and segments[-1] == callback_id:
        return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, parsed.query, parsed.fragment))
    base_path = parsed.path or "/"
    new_path = f"{base_path}{callback_id}" if base_path.endswith("/") else f"{base_path}/{callback_id}"
    return urlunsplit((parsed.scheme, parsed.netloc, new_path, parsed.query, parsed.fragment))


def _configured_mcp_oauth_callback_defaults() -> tuple[int | None, str]:
    """Read top-level `mcp_oauth_callback_port` & `mcp_oauth_callback_url` from non-project config."""
    try:
        from backend.config import load_config_layer_stack

        effective = load_config_layer_stack(cwd=None).effective_non_project_config()
    except Exception:
        return None, ""
    if not isinstance(effective, Mapping):
        return None, ""
    raw_port = effective.get("mcp_oauth_callback_port")
    port = (
        int(raw_port)
        if isinstance(raw_port, int) and not isinstance(raw_port, bool) and 1 <= raw_port <= 65535
        else None
    )
    raw_url = effective.get("mcp_oauth_callback_url")
    url = raw_url.strip() if isinstance(raw_url, str) and raw_url.strip() else ""
    return port, url


def resolve_mcp_oauth_callback_url(
    server_url: str,
    callback_url: str | None = None,
    *,
    issuer_bound: bool = False,
) -> str:
    """Resolve the registered callback URL matching Codex `resolve_mcp_oauth_callback_url`."""
    effective = str(callback_url or "").strip()
    if not effective:
        cfg_port, cfg_url = _configured_mcp_oauth_callback_defaults()
        if cfg_url:
            effective = cfg_url
        elif cfg_port is not None:
            effective = f"http://127.0.0.1:{cfg_port}/callback"
        else:
            effective = "http://127.0.0.1/callback"
    parsed = urlsplit(effective)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
        raise ValueError(f"invalid redirect URI {effective!r}")
    if issuer_bound:
        return effective
    callback_id = callback_id_from_server_url(server_url)
    return append_callback_id_to_redirect_uri(effective, callback_id)


def validate_callback_redirect(
    redirect_uri: str,
    callback_id: str,
    *,
    issuer_bound: bool,
) -> None:
    """Enforce Codex `validate_callback_redirect` RFC 9700 mix-up defense."""
    from mcp.client.auth import OAuthFlowError

    parsed = urlsplit(str(redirect_uri or "").strip())
    segments = [seg for seg in parsed.path.split("/") if seg]
    has_expected_callback_id = bool(segments) and segments[-1] == callback_id
    if not has_expected_callback_id and not issuer_bound:
        raise OAuthFlowError(
            "OAuth callback requires its expected callback ID or authorization response issuer support"
        )


def _credential_lock_path(service: str, server: str, path: Path) -> Path:
    identity = hashlib.sha256(f"{service}:{server}".encode()).hexdigest()
    return path.parent / f".mcp-oauth-{identity}.lock"


@dataclass
class MCPOAuthLoginFlow:
    """Actual SDK URL and persisted-token milestones of one explicit login."""

    authorization_url: asyncio.Future[str] = field(default_factory=lambda: asyncio.get_running_loop().create_future())
    authenticated: asyncio.Future[None] = field(default_factory=lambda: asyncio.get_running_loop().create_future())


@dataclass
class OAuthTokens:
    """Access + refresh tokens for one MCP server."""

    access_token: str
    refresh_token: str = ""
    expires_at: float = 0.0  # epoch seconds; 0 = no known expiry
    token_type: str = "Bearer"

    def is_expired(self, *, skew_seconds: float = 30.0) -> bool:
        """True if the access token should be treated as expired (with skew)."""
        return bool(self.expires_at) and time.time() >= (self.expires_at - skew_seconds)

    def authorization_header(self) -> str:
        """The value for the HTTP Authorization header."""
        scheme = self.token_type or "Bearer"
        # Normalize "bearer"/"BEARER" → "Bearer" for the header.
        scheme = scheme[:1].upper() + scheme[1:].lower() if scheme else "Bearer"
        return f"{scheme} {self.access_token}"


def _load_mcp_credential_backend():
    """Load the MCP OAuth credential backend honoring `mcp_oauth_credentials_store`."""
    try:
        return load_credential_backend(purpose="mcp_oauth")
    except TypeError:
        return load_credential_backend()


class TokenStore:
    """Per-server OAuth persistence in the OS credential store."""

    def __init__(self, path: Path) -> None:
        self._path = path
        self._service = f"minicode-mcp:{hashlib.sha256(str(path.resolve()).encode()).hexdigest()[:20]}"

    def for_server(self, server_url: str, client_id: str = "") -> "TokenStore":
        endpoint = urlunsplit(urlsplit(server_url.strip())._replace(fragment=""))
        identity = json.dumps([endpoint, client_id.strip()], separators=(",", ":"))
        scope = hashlib.sha256(identity.encode("utf-8")).hexdigest()[:20]
        return TokenStore(self._path.with_name(f"{self._path.stem}-{scope}{self._path.suffix}"))

    def _load(self) -> dict[str, dict[str, Any]]:
        with file_mutation_locks([self._path]):
            return self._load_unlocked()

    def _load_unlocked(self) -> dict[str, dict[str, Any]]:
        try:
            payload = json.loads(self._path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as exc:
            raise MCPTokenStoreError("MCP legacy credential file cannot be read") from exc
        if not isinstance(payload, dict):
            raise MCPTokenStoreError("MCP legacy credential file must contain an object")
        return payload

    def _save(self, data: dict[str, dict[str, Any]]) -> None:
        with file_mutation_locks([self._path]):
            self._save_unlocked(data)

    def _save_unlocked(self, data: dict[str, dict[str, Any]]) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        # Restrict the token file to the owner. These are live bearer + refresh
        # credentials; a world-readable JSON is a standing exfiltration target.
        # Pre-create a new file with 0600 so the atomic publisher preserves that
        # mode and never exposes a first-write token file under the normal 0666
        # creation mode, even briefly.
        try:
            os.chmod(self._path.parent, 0o700)
        except OSError:
            pass
        if not self._path.exists():
            try:
                fd = os.open(self._path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            except FileExistsError:
                pass
            else:
                os.close(fd)
        atomic_write_text(
            self._path,
            json.dumps(data, ensure_ascii=False, indent=2) + "\n",
        )
        try:
            os.chmod(self._path, 0o600)
        except OSError:
            pass

    def get(self, server: str) -> OAuthTokens | None:
        keyring, credential_errors, _ = _load_mcp_credential_backend()
        with file_mutation_locks([self._path]):
            try:
                secret = keyring.get_password(self._service, f"{server}:legacy")
            except credential_errors as exc:
                raise MCPTokenStoreError("MCP credential store cannot read legacy credentials") from exc
            legacy_data = self._load_unlocked() if secret is None else {}
            try:
                row = json.loads(secret) if secret is not None else legacy_data.get(server)
                if row is None and secret is None:
                    return None
                if not isinstance(row, dict) or not isinstance(row.get("access_token"), str) or not row["access_token"].strip():
                    raise ValueError("stored access token must be a non-empty string")
                expires_at = float(row.get("expires_at", 0.0) or 0.0)
                if not math.isfinite(expires_at):
                    raise ValueError("stored expiry must be finite")
                tokens = OAuthTokens(
                    access_token=row["access_token"],
                    refresh_token=str(row.get("refresh_token") or ""),
                    expires_at=expires_at,
                    token_type=str(row.get("token_type", "Bearer") or "Bearer"),
                )
            except (KeyError, TypeError, ValueError, OverflowError) as exc:
                raise MCPTokenStoreError("MCP legacy credential record is invalid") from exc
            if secret is None:
                self.set(server, tokens)
            return tokens

    def _commit_credentials(self, server: str, changes: dict[str, str | None]) -> None:
        keyring, credential_errors, PasswordDeleteError = _load_mcp_credential_backend()
        with file_mutation_locks([self._path]):
            legacy_data = self._load_unlocked()
            original_file = self._path.read_bytes() if self._path.exists() else None
            try:
                previous = {suffix: keyring.get_password(self._service, f"{server}:{suffix}") for suffix in changes}
            except credential_errors as exc:
                raise MCPTokenStoreError("MCP credential store cannot read the previous credential family") from exc
            try:
                for suffix, value in changes.items():
                    if value is None:
                        try:
                            keyring.delete_password(self._service, f"{server}:{suffix}")
                        except PasswordDeleteError:
                            pass
                    else:
                        keyring.set_password(self._service, f"{server}:{suffix}", value)
                if server in legacy_data:
                    legacy_data.pop(server)
                    self._save_unlocked(legacy_data)
            except Exception as failure:
                rollback_errors = []
                for suffix, value in previous.items():
                    try:
                        if value is None:
                            try:
                                keyring.delete_password(self._service, f"{server}:{suffix}")
                            except PasswordDeleteError:
                                pass
                        else:
                            keyring.set_password(self._service, f"{server}:{suffix}", value)
                    except credential_errors as exc:
                        rollback_errors.append(exc)
                try:
                    current_file = self._path.read_bytes() if self._path.exists() else None
                    if current_file != original_file:
                        if original_file is None:
                            self._path.unlink()
                        else:
                            atomic_write_text(self._path, original_file.decode("utf-8"))
                except OSError as exc:
                    rollback_errors.append(exc)
                if rollback_errors:
                    raise ExceptionGroup("MCP credential publication and rollback failed", [failure, *rollback_errors]) from failure
                if isinstance(failure, credential_errors):
                    raise MCPTokenStoreError("MCP credential store rejected the credential family") from failure
                raise

    def set(self, server: str, tokens: OAuthTokens) -> None:
        payload = {
            "access_token": tokens.access_token,
            "refresh_token": tokens.refresh_token,
            "expires_at": tokens.expires_at,
            "token_type": tokens.token_type,
        }
        self._commit_credentials(server, {"legacy": json.dumps(payload)})

    def clear(self, server: str) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        with FileLock(str(_credential_lock_path(self._service, server, self._path)), timeout=60):
            self._commit_credentials(server, dict.fromkeys(("legacy", "tokens", "client")))

    def sdk_storage(self, server: str, *, oauth_login: MCPOAuthLoginFlow | None = None) -> "SDKTokenStorage":
        return SDKTokenStorage(self, server, oauth_login=oauth_login)

    def has_sdk_tokens(self, server: str) -> bool:
        keyring, credential_errors, _ = _load_mcp_credential_backend()
        try:
            raw = keyring.get_password(self._service, f"{server}:tokens")
        except credential_errors as exc:
            raise MCPTokenStoreError("MCP credential store cannot read SDK tokens") from exc
        if raw is None:
            return False
        SDKTokenStorage._parse_tokens(raw)
        return True

    def startup_identity(self, server: str) -> tuple[str, bool]:
        """Fingerprint protected discovery credentials without publishing their values."""
        legacy = self.get(server)
        keyring, credential_errors, _ = _load_mcp_credential_backend()
        try:
            tokens = keyring.get_password(self._service, f"{server}:tokens")
            client = keyring.get_password(self._service, f"{server}:client")
        except credential_errors as exc:
            raise MCPTokenStoreError("MCP credential store cannot read startup credentials") from exc
        if tokens is not None:
            SDKTokenStorage._parse_tokens(tokens)
        value = [vars(legacy) if legacy is not None else None, tokens, client]
        return hashlib.sha256(json.dumps(value, sort_keys=True).encode("utf-8")).hexdigest(), any(item is not None for item in value)


class SDKTokenStorage:
    """Adapter for the official MCP SDK TokenStorage protocol."""

    def __init__(self, store: TokenStore, server: str, *, oauth_login: MCPOAuthLoginFlow | None = None) -> None:
        self._store = store
        self._service = store._service
        self._server = server
        self._oauth_login = oauth_login
        self._login_client_info: Any = None
        self.refresh_lock_path = _credential_lock_path(store._service, server, store._path)
        self.refresh_lock = AsyncFileLock(str(self.refresh_lock_path), timeout=60)
        self.expires_at: float | None = None
        self.oauth_metadata: Any = None
        self.protected_resource_metadata: Any = None
        self.auth_server_url: str | None = None
        self.bound_issuer: str | None = None
        self.context: Any = None

    async def _get(self, suffix: str) -> str | None:
        def read():
            keyring, credential_errors, _ = _load_mcp_credential_backend()
            try:
                return keyring.get_password(self._service, f"{self._server}:{suffix}")
            except credential_errors as exc:
                raise MCPTokenStoreError("MCP credential store cannot read SDK credentials") from exc

        return await asyncio.to_thread(read)

    async def _set(self, suffix: str, value: str) -> None:
        def publish():
            keyring, credential_errors, _ = _load_mcp_credential_backend()
            try:
                keyring.set_password(self._service, f"{self._server}:{suffix}", value)
            except credential_errors as exc:
                raise MCPTokenStoreError("MCP credential store cannot save SDK credentials") from exc

        await self._finish_write(publish)

    async def _finish_write(self, publish: Callable[[], None]) -> None:
        write = asyncio.create_task(to_thread_cancel_safe(publish))
        cancelled = False
        # Native credential writes cannot be cancelled. Finish this one write
        # before releasing its refresh lock, including on repeated cancellation.
        while not write.done():
            try:
                await asyncio.shield(write)
            except asyncio.CancelledError:
                cancelled = True
        write.result()
        if cancelled:
            raise asyncio.CancelledError

    @staticmethod
    def _parse_tokens(raw: str) -> tuple[Any, float | None, Any, Any, str | None, str | None]:
        from mcp.shared.auth import OAuthMetadata, OAuthToken, ProtectedResourceMetadata

        try:
            payload = json.loads(raw)
            if not isinstance(payload, dict):
                raise ValueError("stored SDK token must be an object")
            # Old records lack acquisition time; preserve the one-time refresh.
            expiry = payload.pop("_minicode_expires_at", 1.0 if payload.get("expires_in") is not None else None)
            expires_at = float(expiry) if expiry is not None else None
            if expires_at is not None and not math.isfinite(expires_at):
                raise ValueError("stored expiry must be finite")
            metadata = payload.pop("_minicode_oauth_metadata", None)
            resource = payload.pop("_minicode_resource_metadata", None)
            auth_server_url = payload.pop("_minicode_auth_server_url", None)
            bound_issuer = payload.pop("_minicode_bound_issuer", None)
            if auth_server_url is not None and not isinstance(auth_server_url, str):
                raise ValueError("stored auth server URL must be a string")
            if bound_issuer is not None and not isinstance(bound_issuer, str):
                raise ValueError("stored bound issuer must be a string")
            oauth_metadata = OAuthMetadata.model_validate(metadata) if metadata is not None else None
            protected_resource_metadata = ProtectedResourceMetadata.model_validate(resource) if resource is not None else None
            tokens = OAuthToken.model_validate(payload)
            if not tokens.access_token.strip():
                raise ValueError("stored access token must not be empty")
            if bound_issuer is None and oauth_metadata is not None:
                bound_issuer = _metadata_issuer(oauth_metadata)
        except (TypeError, ValueError, OverflowError) as exc:
            raise MCPTokenStoreError("MCP SDK token record is invalid") from exc
        return tokens, expires_at, oauth_metadata, protected_resource_metadata, auth_server_url, bound_issuer

    async def get_tokens(self) -> Any | None:
        raw = await self._get("tokens")
        if raw is None:
            self.expires_at = None
            self.bound_issuer = None
            return None
        tokens, expires_at, oauth_metadata, protected_resource_metadata, auth_server_url, bound_issuer = self._parse_tokens(raw)
        self.expires_at = expires_at
        self.oauth_metadata = oauth_metadata
        self.protected_resource_metadata = protected_resource_metadata
        self.auth_server_url = auth_server_url
        self.bound_issuer = bound_issuer
        return tokens

    async def set_tokens(self, tokens: Any) -> None:
        payload = tokens.model_dump(mode="json")
        expires_at = time.time() + tokens.expires_in if tokens.expires_in is not None else None
        payload["_minicode_expires_at"] = expires_at
        bound_issuer = self.bound_issuer
        if self.context is not None:
            metadata = self.context.oauth_metadata
            resource = self.context.protected_resource_metadata
            payload["_minicode_oauth_metadata"] = metadata.model_dump(mode="json") if metadata is not None else None
            payload["_minicode_resource_metadata"] = resource.model_dump(mode="json") if resource is not None else None
            payload["_minicode_auth_server_url"] = self.context.auth_server_url
            meta_issuer = _metadata_issuer(metadata)
            if meta_issuer is not None:
                bound_issuer = meta_issuer
        if bound_issuer is not None:
            payload["_minicode_bound_issuer"] = bound_issuer
        serialized = json.dumps(payload)
        if self._oauth_login is None:
            await self._set("tokens", serialized)
        else:
            # An explicit login registers for its current callback. Commit that
            # client and the validated grant together, acquiring the cross-process
            # lock only for the brief persistence write (never across the browser wait).
            changes: dict[str, str | None] = {"tokens": serialized}
            if self._login_client_info is not None:
                changes["client"] = self._login_client_info.model_dump_json()
            self.refresh_lock_path.parent.mkdir(parents=True, exist_ok=True)
            async with self.refresh_lock:
                await self._finish_write(lambda: self._store._commit_credentials(self._server, changes))
            self._oauth_login = None
            self._login_client_info = None
        self.expires_at = expires_at
        self.bound_issuer = bound_issuer

    async def get_client_info(self) -> Any | None:
        if self._oauth_login is not None:
            return self._login_client_info
        from mcp.shared.auth import OAuthClientInformationFull

        raw = await self._get("client")
        if raw is None:
            return None
        try:
            return OAuthClientInformationFull.model_validate_json(raw)
        except (TypeError, ValueError) as exc:
            raise MCPTokenStoreError("MCP SDK client record is invalid") from exc

    async def set_client_info(self, client_info: Any) -> None:
        if self._oauth_login is None:
            await self._set("client", client_info.model_dump_json())
        else:
            self._login_client_info = client_info


class CredentialOAuthProvider(SDKOAuthClientProvider):
    """Keep the SDK flow inside its shared credential's refresh transaction."""

    # Process-wide coalesced detached refresh tasks keyed by credential lock path.
    # Matches Codex `rmcp-client/src/oauth/refresh_transaction.rs:61-88`:
    # once a rotating refresh token POST is dispatched, caller cancellation
    # (`asyncio.CancelledError`) must NOT abort receiving or persisting the
    # rotated refresh token.
    _ACTIVE_REFRESH_TASKS: dict[tuple[int, str], asyncio.Task[bool]] = {}
    _REFRESH_REQUEST_TIMEOUT_SECONDS: float = 45.0

    def __init__(
        self,
        *args: Any,
        configured_client_info: Any = None,
        configured_oauth_resource: str = "",
        oauth_login: MCPOAuthLoginFlow | None = None,
        refresh_http_client_factory: Any = None,
        callback_owner: Any = None,
        expected_callback_id: str = "",
        **kwargs: Any,
    ) -> None:
        super().__init__(*args, **kwargs)
        self._configured_client_info = configured_client_info
        self._configured_oauth_resource = configured_oauth_resource.strip()
        self._oauth_login = oauth_login
        self._force_authorization = oauth_login is not None
        self._refresh_http_client_factory = refresh_http_client_factory
        self._callback_owner = callback_owner
        self._expected_callback_id = str(expected_callback_id or "").strip()
        self._oauth_metadata_supports_iss: bool = False
        self.context.storage.context = self.context
        if self._configured_oauth_resource:
            self.context.get_resource_url = lambda: self._configured_oauth_resource
            self.context.should_include_resource_param = lambda _protocol_version=None: True

    def set_refresh_client_factory(self, factory: Any) -> None:
        """Bind a transport-compatible httpx.AsyncClient factory for detached refreshes."""
        self._refresh_http_client_factory = factory

    @staticmethod
    def _detect_custom_caller_transport() -> Any:
        """Return a non-default httpx transport (e.g. MockTransport) from the active httpx caller, if any."""
        import inspect

        frame = inspect.currentframe()
        try:
            current = frame.f_back if frame is not None else None
            for _ in range(8):
                if current is None:
                    break
                candidate = current.f_locals.get("self")
                if isinstance(candidate, httpx.AsyncClient):
                    transport = getattr(candidate, "_transport", None)
                    if transport is not None and not isinstance(transport, httpx.AsyncHTTPTransport):
                        return transport
                    return None
                current = current.f_back
            return None
        finally:
            del frame

    @staticmethod
    @asynccontextmanager
    async def _borrow_transport_client(transport: Any, timeout: float):
        class _TransportSender:
            async def send(self, req: httpx.Request) -> httpx.Response:
                resp = await transport.handle_async_request(req)
                resp.request = req
                await resp.aread()
                return resp

        yield _TransportSender()

    def _refresh_transaction_key(self) -> str:
        storage = self.context.storage
        lock_path = getattr(storage, "refresh_lock_path", None)
        server_key = str(getattr(storage, "_server", "") or getattr(self.context, "server_url", "") or "")
        return f"{server_key}::{lock_path}"

    async def _execute_detached_refresh_transaction(
        self,
        *,
        protocol_version: str | None = None,
        force_refresh: bool = False,
        sent_auth: str | None = None,
        timeout: float | None = None,
        http_client_factory: Any = None,
    ) -> bool:
        """Run serialized read-refresh-persist inside a detached task that survives caller cancel."""
        storage = self.context.storage
        req_timeout = float(timeout if timeout is not None else self._REFRESH_REQUEST_TIMEOUT_SECONDS)
        storage.refresh_lock_path.parent.mkdir(parents=True, exist_ok=True)
        async with storage.refresh_lock:
            async with self.context.lock:
                self._initialized = False
                await self._initialize()
                if self.context.is_token_valid():
                    if not force_refresh:
                        return True
                    if (
                        sent_auth is not None
                        and self.context.current_tokens is not None
                        and f"Bearer {self.context.current_tokens.access_token}" != sent_auth
                    ):
                        return True
                if not self.context.can_refresh_token():
                    return False
                if protocol_version is not None:
                    self.context.protocol_version = protocol_version
                refresh_request = await self._refresh_token()

            factory = http_client_factory or self._refresh_http_client_factory
            client_cm = (
                factory()
                if callable(factory)
                else httpx.AsyncClient(follow_redirects=False, timeout=req_timeout)
            )
            async with client_cm as client:
                refresh_response = await asyncio.wait_for(
                    client.send(refresh_request),
                    timeout=req_timeout,
                )
                for _ in range(_AUTH_REDIRECT_LIMIT):
                    follow = next_request_within_origin(refresh_response)
                    if follow is None:
                        break
                    refresh_response = await asyncio.wait_for(
                        client.send(follow),
                        timeout=req_timeout,
                    )

            async with self.context.lock:
                ok = await self._handle_refresh_response(refresh_response)
                if not ok:
                    self._initialized = False
                return bool(ok)

    async def refresh_if_needed(
        self,
        *,
        protocol_version: str | None = None,
        force_refresh: bool = False,
        sent_auth: str | None = None,
        timeout: float | None = None,
        http_client_factory: Any = None,
    ) -> tuple[bool, float]:
        """Refresh expired/401 OAuth credentials via a cancel-proof coalesced background task.

        Returns ``(refreshed_or_valid, elapsed_seconds)``. If the caller is cancelled while
        awaiting, the underlying background task continues running to persist any rotated
        refresh token emitted by the provider.
        """
        started = time.monotonic()
        if not force_refresh:
            async with self.context.lock:
                self._initialized = False
                await self._initialize()
                if self.context.is_token_valid():
                    return False, 0.0
                if not self.context.can_refresh_token():
                    return False, 0.0

        loop = asyncio.get_running_loop()
        tx_key = (id(loop), self._refresh_transaction_key())
        existing_task = self._ACTIVE_REFRESH_TASKS.get(tx_key)
        joined_existing = False
        if existing_task is None or existing_task.done():
            task = asyncio.create_task(
                self._execute_detached_refresh_transaction(
                    protocol_version=protocol_version,
                    force_refresh=force_refresh,
                    sent_auth=sent_auth,
                    timeout=timeout,
                    http_client_factory=http_client_factory,
                ),
                name=f"mcp-oauth-refresh:{tx_key[1]}",
            )
            self._ACTIVE_REFRESH_TASKS[tx_key] = task

            def _cleanup(done_task: asyncio.Task[bool], key: tuple[int, str] = tx_key) -> None:
                if self._ACTIVE_REFRESH_TASKS.get(key) is done_task:
                    self._ACTIVE_REFRESH_TASKS.pop(key, None)
                if not done_task.cancelled():
                    try:
                        done_task.exception()
                    except Exception:
                        pass

            task.add_done_callback(_cleanup)
            active_task = task
        else:
            joined_existing = True
            active_task = existing_task

        result = await asyncio.shield(active_task)
        if joined_existing:
            async with self.context.lock:
                self._initialized = False
                await self._initialize()
        return bool(result), max(0.0, time.monotonic() - started)

    async def _validate_resource_match(self, prm: Any) -> None:
        if not self._configured_oauth_resource:
            await super()._validate_resource_match(prm)
            return
        prm_resource = str(prm.resource) if getattr(prm, "resource", None) else None
        if not prm_resource:
            return
        from mcp.shared.auth_utils import check_resource_allowed, resource_url_from_server_url

        default_resource = resource_url_from_server_url(self.context.server_url)
        if check_resource_allowed(
            requested_resource=self._configured_oauth_resource,
            configured_resource=prm_resource,
        ) or check_resource_allowed(
            requested_resource=default_resource,
            configured_resource=prm_resource,
        ):
            return
        await super()._validate_resource_match(prm)

    async def _initialize(self) -> None:
        await super()._initialize()
        storage = self.context.storage
        self.context.token_expiry_time = storage.expires_at
        self.context.oauth_metadata = storage.oauth_metadata
        self.context.protected_resource_metadata = storage.protected_resource_metadata
        self.context.auth_server_url = storage.auth_server_url
        if self._configured_client_info is not None:
            if self.context.client_info != self._configured_client_info:
                await storage.set_client_info(self._configured_client_info)
            self.context.client_info = self._configured_client_info

        # Explicit login asks the SDK to authorize again, while preserving the
        # persisted tokens until the new authorization-code grant succeeds.
        if self._force_authorization:
            self.context.clear_tokens()
            self._force_authorization = False

    async def _handle_oauth_metadata_response(self, response: httpx.Response) -> None:
        from mcp.client.auth import OAuthFlowError

        raw_supports_iss = False
        try:
            raw_payload = response.json()
            if isinstance(raw_payload, Mapping):
                raw_supports_iss = raw_payload.get("authorization_response_iss_parameter_supported") is True
        except Exception:
            raw_supports_iss = False
        await super()._handle_oauth_metadata_response(response)
        metadata = self.context.oauth_metadata
        validate_authorization_server_endpoints(metadata)
        supports_iss = bool(raw_supports_iss or _metadata_supports_iss_param(metadata))
        self._oauth_metadata_supports_iss = supports_iss
        if supports_iss and not _metadata_issuer(metadata):
            raise OAuthFlowError(
                "OAuth authorization server advertises issuer support without a metadata issuer"
            )
        if not supports_iss and self._expected_callback_id:
            if self._configured_client_info is None and self._callback_owner is not None:
                updated_uri = self._callback_owner.activate_callback_id(self._expected_callback_id)
                self.context.client_metadata.redirect_uris = [updated_uri]
            elif self.context.client_metadata.redirect_uris:
                validate_callback_redirect(
                    str(self.context.client_metadata.redirect_uris[0]),
                    self._expected_callback_id,
                    issuer_bound=False,
                )

    async def _refresh_token(self) -> httpx.Request:
        storage = self.context.storage
        tokens = self.context.current_tokens
        validate_refresh_token_issuer(
            self.context.oauth_metadata,
            getattr(storage, "bound_issuer", None),
            has_refresh_token=bool(tokens and getattr(tokens, "refresh_token", None)),
            server_name=str(getattr(storage, "_server", "") or ""),
        )
        return await super()._refresh_token()

    async def _perform_authorization_code_grant(self) -> tuple[str, str]:
        from mcp.client.auth import OAuthFlowError

        metadata = self.context.oauth_metadata
        validate_authorization_server_endpoints(metadata)
        supports_iss = bool(self._oauth_metadata_supports_iss or _metadata_supports_iss_param(metadata))
        expected_issuer = _metadata_issuer(metadata)
        if supports_iss and not expected_issuer:
            raise OAuthFlowError(
                "OAuth authorization server advertises issuer support without a metadata issuer"
            )
        if self._expected_callback_id and self.context.client_metadata.redirect_uris:
            validate_callback_redirect(
                str(self.context.client_metadata.redirect_uris[0]),
                self._expected_callback_id,
                issuer_bound=supports_iss,
            )
        auth_code, code_verifier = await super()._perform_authorization_code_grant()
        received_iss = getattr(self._callback_owner, "received_iss", None) if self._callback_owner is not None else None
        if supports_iss:
            if not received_iss or not expected_issuer or received_iss != expected_issuer:
                raise OAuthFlowError(
                    f"OAuth authorization response issuer mismatch (expected {expected_issuer!r}, got {received_iss!r})"
                )
        elif received_iss and expected_issuer and received_iss != expected_issuer:
            raise OAuthFlowError(
                f"OAuth authorization response issuer mismatch (expected {expected_issuer!r}, got {received_iss!r})"
            )
        return auth_code, code_verifier

    async def _handle_token_response(self, response: Any) -> None:
        await super()._handle_token_response(response)
        login = self._oauth_login
        if login is not None and not login.authenticated.done():
            login.authenticated.set_result(None)

    async def async_auth_flow(self, request: Any):
        storage = self.context.storage
        response: Any = None
        step_up = False
        sent_auth: str | None = None
        force_auth = bool(self._force_authorization)

        if force_auth:
            async with self.context.lock:
                self._initialized = False
                await self._initialize()
            request.headers.pop("Authorization", None)
        else:
            async with self.context.lock:
                self._initialized = False
                await self._initialize()
                needs_refresh = not self.context.is_token_valid() and self.context.can_refresh_token()

            if needs_refresh:
                # Shielded detached refresh transaction prevents caller cancellation
                # from losing a provider-rotated refresh token before disk persistence.
                custom_transport = (
                    None
                    if self._refresh_http_client_factory is not None
                    else self._detect_custom_caller_transport()
                )
                refresh_factory = (
                    (lambda _t=custom_transport: self._borrow_transport_client(_t, self._REFRESH_REQUEST_TIMEOUT_SECONDS))
                    if custom_transport is not None
                    else None
                )
                try:
                    await self.refresh_if_needed(
                        protocol_version=request.headers.get("MCP-Protocol-Version"),
                        http_client_factory=refresh_factory,
                    )
                except asyncio.CancelledError:
                    raise
                except Exception:
                    logger.warning("Detached MCP OAuth pre-request refresh failed", exc_info=True)

            async with self.context.lock:
                if self.context.is_token_valid():
                    self._add_auth_header(request)
                sent_auth = request.headers.get("Authorization")

        # Do not hold storage.refresh_lock or self.context.lock across
        # the peer's business HTTP response wait (slow JSON / SSE headers).
        response = yield request
        step_up = (
            response.status_code == 403
            and extract_field_from_www_auth(response, "error") == "insufficient_scope"
        )
        if response.status_code != 401 and not step_up:
            return

        pending_retry: Any = None
        if not force_auth and not step_up:
            custom_transport = (
                None
                if self._refresh_http_client_factory is not None
                else self._detect_custom_caller_transport()
            )
            refresh_factory = (
                (lambda _t=custom_transport: self._borrow_transport_client(_t, self._REFRESH_REQUEST_TIMEOUT_SECONDS))
                if custom_transport is not None
                else None
            )
            try:
                refreshed, _ = await self.refresh_if_needed(
                    protocol_version=request.headers.get("MCP-Protocol-Version"),
                    force_refresh=True,
                    sent_auth=sent_auth,
                    http_client_factory=refresh_factory,
                )
            except asyncio.CancelledError:
                raise
            except Exception:
                refreshed = False
            if refreshed:
                async with self.context.lock:
                    if self.context.is_token_valid():
                        self._add_auth_header(request)
                        pending_retry = request

        if pending_retry is None:
            if not force_auth:
                storage.refresh_lock_path.parent.mkdir(parents=True, exist_ok=True)
                async with storage.refresh_lock:
                    async with self.context.lock:
                        # Re-read inside the lock: another manager/process may
                        # have rotated tokens during the concurrent 401 window.
                        self._initialized = False
                        await self._initialize()
                        if (
                            not step_up
                            and self.context.is_token_valid()
                            and self.context.current_tokens is not None
                            and f"Bearer {self.context.current_tokens.access_token}" != sent_auth
                        ):
                            self._add_auth_header(request)
                            pending_retry = request

            # NEVER hold storage.refresh_lock (60s FileLock) across the interactive
            # browser OAuth flow (which awaits callback_handler for up to 300s).
            if pending_retry is None:
                if force_auth:
                    async with self.context.lock:
                        self._initialized = True
                        self.context.clear_tokens()
                flow = super().async_auth_flow(request)
                fed_initial_response = False
                try:
                    outgoing = await anext(flow)
                    while True:
                        if outgoing is request:
                            if not fed_initial_response:
                                fed_initial_response = True
                                outgoing = await flow.asend(response)
                                continue
                            pending_retry = outgoing
                            break
                        auth_response = yield outgoing
                        outgoing = await flow.asend(auth_response)
                except StopAsyncIteration:
                    return
                finally:
                    await flow.aclose()

        if pending_retry is not None:
            yield pending_retry


class LoopbackOAuthCallback:
    def __init__(
        self,
        server: asyncio.AbstractServer,
        future: asyncio.Future[tuple[str, str | None]],
        *,
        oauth_login: MCPOAuthLoginFlow | None,
        callback_path: str,
        handler_tasks: set[asyncio.Task[None]],
        redirect_host: str = "127.0.0.1",
        received_iss_box: list[str | None] | None = None,
        callback_path_box: list[str] | None = None,
    ) -> None:
        self.server = server
        self.future = future
        self._oauth_login = oauth_login
        self._callback_path_box = callback_path_box if callback_path_box is not None else [callback_path]
        self.callback_path = self._callback_path_box[0]
        self._handler_tasks = handler_tasks
        self._received_iss_box = received_iss_box if received_iss_box is not None else [None]
        socket = server.sockets[0]
        self._redirect_origin = f"http://{f'[{redirect_host}]' if ':' in redirect_host else redirect_host}:{socket.getsockname()[1]}"
        self.redirect_uri = f"{self._redirect_origin}{self.callback_path}"

    def activate_callback_id(self, callback_id: str) -> str:
        """Append callback_id to the active callback path/URI unless already present."""
        updated = append_callback_id_to_redirect_uri(self.redirect_uri, callback_id)
        updated_path = urlsplit(updated).path
        self._callback_path_box[0] = updated_path
        self.callback_path = updated_path
        self.redirect_uri = updated
        return updated

    @property
    def received_iss(self) -> str | None:
        return self._received_iss_box[0] if self._received_iss_box else None

    async def redirect(self, url: str) -> None:
        parsed = urlsplit(str(url or "").strip())
        if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
            raise ValueError(f"OAuth authorization URL must use HTTP or HTTPS: {url!r}")
        # Startup/status discovery may learn that auth is required. Only an
        # explicit login publishes the URL for the desktop to open.
        if self._oauth_login is None:
            raise MCPAuthenticationRequired(url)
        if not self._oauth_login.authorization_url.done():
            self._oauth_login.authorization_url.set_result(url)

    async def callback(self) -> tuple[str, str | None]:
        try:
            return await asyncio.wait_for(self.future, timeout=300.0)
        finally:
            await self.close()

    async def close(self) -> None:
        self.server.close()
        # Accepted transports queue connection_made with call_soon. Dispatch
        # those callbacks before taking ownership of their handler tasks.
        await asyncio.sleep(0)
        await self.server.wait_closed()
        # Cancel idle/pre-connect peers so they cannot stall shutdown or raise
        # out of close() and clobber an already-received valid (code, state).
        peers = set(self._handler_tasks)
        for peer in peers:
            if not peer.done():
                peer.cancel()
        if peers:
            await asyncio.gather(*peers, return_exceptions=True)
        if not self.future.done():
            self.future.cancel()

    @property
    def active_connections(self) -> int:
        return len(self._handler_tasks)


_OAUTH_ALLOWED_FIELDS = frozenset({"client_id", "client_secret", "callback_port", "callback_url"})


def parse_loopback_callback_url(
    callback_url: str,
    *,
    callback_port: int | None = None,
) -> tuple[str, str, int | None, str]:
    """Validate an explicit loopback redirect URI and extract host, port, and path."""
    cleaned = callback_url.strip()
    if "\x00" in cleaned:
        raise ValueError("MCP OAuth oauth.callback_url cannot contain NUL")
    parsed = urlsplit(cleaned)
    hostname = (parsed.hostname or "").lower()
    if (
        parsed.scheme.lower() != "http"
        or hostname not in {"127.0.0.1", "localhost", "::1"}
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or not parsed.path
        or not parsed.path.startswith("/")
    ):
        raise ValueError(
            "MCP OAuth oauth.callback_url must be an http://127.0.0.1, http://localhost, or http://[::1] URL with a path and no query or fragment"
        )
    try:
        url_port = parsed.port
    except ValueError as exc:
        raise ValueError(f"invalid MCP OAuth oauth.callback_url port: {exc}") from exc
    if url_port is not None and not (1 <= int(url_port) <= 65535):
        raise ValueError(f"invalid MCP OAuth oauth.callback_url port {url_port!r}: expected 1..65535")
    if url_port is not None and callback_port is not None and int(url_port) != int(callback_port):
        raise ValueError(
            f"MCP OAuth oauth.callback_url port {url_port} does not match oauth.callback_port {callback_port}"
        )
    bind_host = "::1" if hostname == "::1" else "127.0.0.1"
    effective_port = int(url_port) if url_port is not None else callback_port
    return bind_host, hostname, effective_port, parsed.path


def validate_oauth_resource(raw: Any, *, field_label: str = "oauth_resource") -> str:
    """Validate an optional RFC 8707 OAuth protected resource URI."""
    if raw is None:
        return ""
    if not isinstance(raw, str):
        raise ValueError(f"{field_label} must be a string")
    if "\x00" in raw:
        raise ValueError(f"{field_label} cannot contain NUL")
    cleaned = raw.strip()
    if not cleaned:
        return ""
    parsed = urlsplit(cleaned)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname or parsed.fragment:
        raise ValueError(f"{field_label} must be an http or https URL without a fragment")
    return cleaned


def normalize_oauth_scopes(raw: Any, *, field_label: str = "scopes") -> tuple[str, ...]:
    """Validate and deduplicate configured OAuth scopes while preserving order."""
    if raw is None:
        return ()
    if not isinstance(raw, (list, tuple)) or isinstance(raw, (str, bytes)):
        raise ValueError(f"{field_label} must be an array of non-empty strings")
    normalized: list[str] = []
    for item in raw:
        if not isinstance(item, str) or not item.strip() or "\x00" in item:
            raise ValueError(f"{field_label} must be an array of non-empty strings")
        token = item.strip()
        if token not in normalized:
            normalized.append(token)
    return tuple(normalized)


def parse_mcp_oauth_mapping(
    raw_oauth: Any,
    *,
    subject: str = "MCP server",
    allow_unknown_fields: bool = False,
) -> dict[str, Any]:
    """Validate and normalize an MCP server oauth configuration mapping."""
    if raw_oauth is None:
        return {}
    if not isinstance(raw_oauth, Mapping):
        raise ValueError(f"{subject} oauth must be an object")
    unknown_oauth_fields = sorted(set(raw_oauth) - _OAUTH_ALLOWED_FIELDS)
    if unknown_oauth_fields and not allow_unknown_fields:
        raise ValueError(
            f"{subject} oauth contains unsupported fields: "
            + ", ".join(str(field) for field in unknown_oauth_fields)
        )
    client_id = raw_oauth.get("client_id", "")
    if not isinstance(client_id, str):
        raise ValueError(f"{subject} oauth.client_id must be a string")
    if "\x00" in client_id:
        raise ValueError(f"{subject} oauth.client_id cannot contain NUL")
    client_secret = raw_oauth.get("client_secret", "")
    if not isinstance(client_secret, str):
        raise ValueError(f"{subject} oauth.client_secret must be a string")
    if "\x00" in client_secret:
        raise ValueError(f"{subject} oauth.client_secret cannot contain NUL")
    callback_port = raw_oauth.get("callback_port")
    if callback_port is not None and (
        not isinstance(callback_port, int)
        or isinstance(callback_port, bool)
        or not (1 <= callback_port <= 65535)
    ):
        raise ValueError(f"{subject} oauth.callback_port must be an integer between 1 and 65535")
    callback_url = raw_oauth.get("callback_url", "")
    if not isinstance(callback_url, str):
        raise ValueError(f"{subject} oauth.callback_url must be a string")
    cleaned_client_id = client_id.strip()
    cleaned_client_secret = client_secret.strip()
    cleaned_callback_url = callback_url.strip()
    if cleaned_client_secret and not cleaned_client_id:
        raise ValueError(f"{subject} oauth.client_secret requires oauth.client_id")
    if cleaned_callback_url:
        parse_loopback_callback_url(cleaned_callback_url, callback_port=callback_port)
    normalized: dict[str, Any] = {}
    if cleaned_client_id:
        normalized["client_id"] = cleaned_client_id
    if cleaned_client_secret:
        normalized["client_secret"] = cleaned_client_secret
    if callback_port is not None:
        normalized["callback_port"] = callback_port
    if cleaned_callback_url:
        normalized["callback_url"] = cleaned_callback_url
    return normalized


async def create_loopback_callback(
    *,
    oauth_login: MCPOAuthLoginFlow | None = None,
    port: int | None = None,
    callback_url: str = "",
    server_url: str = "",
) -> LoopbackOAuthCallback:
    if port is None and not str(callback_url or "").strip():
        cfg_port, cfg_url = _configured_mcp_oauth_callback_defaults()
        port = cfg_port
        callback_url = cfg_url
    elif port is None:
        cfg_port, _ = _configured_mcp_oauth_callback_defaults()
        if cfg_port is not None:
            parsed_explicit = urlsplit(str(callback_url).strip())
            if parsed_explicit.port is None:
                port = cfg_port
    if port is not None and not 1 <= int(port) <= 65535:
        raise ValueError(f"invalid MCP OAuth callback port {port!r}: expected 1..65535")
    bind_host = "127.0.0.1"
    redirect_host = "127.0.0.1"
    effective_port = port
    callback_path = "/callback"
    cleaned_callback_url = str(callback_url or "").strip()
    if cleaned_callback_url:
        bind_host, redirect_host, effective_port, callback_path = parse_loopback_callback_url(
            cleaned_callback_url,
            callback_port=port,
        )
    elif server_url:
        parsed_server_url = urlsplit(server_url)
        if parsed_server_url.scheme not in {"http", "https"} or not parsed_server_url.hostname:
            raise ValueError(f"invalid MCP server URL {server_url!r}")
        normalized_server_url = urlunsplit(
            (
                parsed_server_url.scheme,
                parsed_server_url.netloc,
                parsed_server_url.path,
                parsed_server_url.query,
                "",
            )
        )
        callback_id = base64.urlsafe_b64encode(
            hashlib.sha256(normalized_server_url.encode("utf-8")).digest()[:9]
        ).decode("ascii").rstrip("=")
        callback_path = f"/callback/{callback_id}"

    loop = asyncio.get_running_loop()
    result: asyncio.Future[tuple[str, str | None]] = loop.create_future()
    handler_tasks: set[asyncio.Task[None]] = set()
    received_iss_box: list[str | None] = [None]
    callback_path_box: list[str] = [callback_path]

    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            try:
                header = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
            except (
                asyncio.IncompleteReadError,
                asyncio.LimitOverrunError,
                TimeoutError,
                asyncio.TimeoutError,
                ConnectionError,
                OSError,
            ):
                return
            first_line = header.split(b"\r\n", 1)[0].decode("ascii", errors="replace")
            request_parts = first_line.split(" ", 2)
            target = request_parts[1] if len(request_parts) == 3 else ""
            parsed_target = urlsplit(target)
            query = parse_qs(parsed_target.query, keep_blank_values=True)
            code = str((query.get("code") or [""])[0])
            state = str((query.get("state") or [""])[0]) or None
            iss_param = str((query.get("iss") or [""])[0]).strip() or None
            error = str((query.get("error") or [""])[0])
            error_description = str((query.get("error_description") or [""])[0])
            valid_route = (
                len(request_parts) == 3
                and request_parts[0] == "GET"
                and parsed_target.path == callback_path_box[0]
            )
            if not valid_route or not (error or (code and state)):
                status = b"400 Bad Request"
                body = b"Invalid OAuth callback."
            elif error:
                status = b"400 Bad Request"
                message = error_description or error
                body = b"OAuth authorization failed. You can close this window."
                if not result.done():
                    result.set_exception(RuntimeError(f"OAuth authorization failed: {message}"))
            elif not result.done():
                status = b"200 OK"
                body = b"MiniCode authorization completed. You can close this window."
                received_iss_box[0] = iss_param
                result.set_result((code, state))
            else:
                status = b"409 Conflict"
                body = b"OAuth callback has already completed."
            try:
                writer.write(
                    b"HTTP/1.1 "
                    + status
                    + b"\r\nContent-Type: text/plain; charset=utf-8\r\n"
                    + f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode("ascii")
                    + body
                )
                await writer.drain()
            except (ConnectionError, OSError):
                pass
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except (ConnectionError, OSError, asyncio.CancelledError):
                pass

    def own_connection(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        task = asyncio.create_task(handle(reader, writer))
        handler_tasks.add(task)

        def _cleanup_connection(done_task: asyncio.Task[None], _writer: asyncio.StreamWriter = writer) -> None:
            handler_tasks.discard(done_task)
            if not _writer.is_closing():
                try:
                    _writer.close()
                except (ConnectionError, OSError):
                    pass

        task.add_done_callback(_cleanup_connection)

    server = await asyncio.start_server(own_connection, bind_host, int(effective_port or 0))
    return LoopbackOAuthCallback(
        server,
        result,
        oauth_login=oauth_login,
        callback_path=callback_path,
        handler_tasks=handler_tasks,
        redirect_host=redirect_host,
        received_iss_box=received_iss_box,
        callback_path_box=callback_path_box,
    )


async def create_sdk_oauth_provider(
    server_url: str,
    server_name: str,
    store: TokenStore,
    *,
    oauth_login: MCPOAuthLoginFlow | None = None,
    client_id: str = "",
    client_secret: str = "",
    callback_port: int | None = None,
    callback_url: str = "",
    oauth_resource: str = "",
    scopes: tuple[str, ...] | list[str] = (),
) -> tuple[Any, LoopbackOAuthCallback]:
    from mcp.shared.auth import OAuthClientInformationFull, OAuthClientMetadata

    normalized_client_id = str(client_id or "").strip()
    normalized_client_secret = str(client_secret or "").strip()
    if normalized_client_secret and not normalized_client_id:
        raise ValueError("MCP OAuth oauth.client_secret requires oauth.client_id")
    normalized_oauth_resource = validate_oauth_resource(oauth_resource, field_label="oauth_resource")
    normalized_scopes = " ".join(normalize_oauth_scopes(list(scopes) if scopes else (), field_label="scopes"))

    callback = await create_loopback_callback(
        oauth_login=oauth_login,
        port=callback_port,
        callback_url=callback_url,
        server_url=server_url,
    )
    try:
        metadata = OAuthClientMetadata(
            redirect_uris=[callback.redirect_uri],
            token_endpoint_auth_method="client_secret_post" if normalized_client_secret else "none",
            client_name="MiniCode Desktop",
            scope=normalized_scopes or None,
        )
        # Name-only credentials cannot establish which endpoint owns them.
        storage = store.for_server(server_url, normalized_client_id).sdk_storage(
            server_name,
            oauth_login=oauth_login,
        )
        configured_client_info = (
            OAuthClientInformationFull(
                **metadata.model_dump(),
                client_id=normalized_client_id,
                client_secret=normalized_client_secret or None,
            )
            if normalized_client_id
            else None
        )
        expected_callback_id = callback_id_from_server_url(server_url) if server_url else ""
        provider = CredentialOAuthProvider(
            server_url,
            metadata,
            storage,
            redirect_handler=callback.redirect,
            callback_handler=callback.callback,
            configured_client_info=configured_client_info,
            configured_oauth_resource=normalized_oauth_resource,
            oauth_login=oauth_login,
            callback_owner=callback,
            expected_callback_id=expected_callback_id,
        )
    except BaseException:
        await callback.close()
        raise
    return provider, callback
