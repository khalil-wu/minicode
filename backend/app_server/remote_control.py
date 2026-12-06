"""Canonical remote-control contracts delegated to an explicitly supplied handle."""
from __future__ import annotations

import errno
import inspect
from collections.abc import Mapping
from typing import Any, Literal, Protocol

from .protocol import INTERNAL_ERROR, INVALID_REQUEST, JsonRpcError


class RemoteControlHandle(Protocol):
    """A transport owner, never inferred from SSH hosts or a local device dictionary."""

    def ensure_remote_control_allowed(self) -> None: ...
    def status(self) -> dict[str, Any]: ...
    async def enable(self, app_server_client_name: str | None) -> dict[str, Any]: ...
    def enable_ephemeral(self) -> dict[str, Any]: ...
    async def disable(self, app_server_client_name: str | None) -> dict[str, Any]: ...
    async def disable_ephemeral(self) -> dict[str, Any]: ...
    async def start_pairing(self, params: dict[str, Any], app_server_client_name: str | None) -> dict[str, Any]: ...
    async def pairing_status(self, params: dict[str, Any]) -> dict[str, Any]: ...
    async def list_clients(self, params: dict[str, Any]) -> dict[str, Any]: ...
    async def revoke_client(self, params: dict[str, Any]) -> dict[str, Any]: ...


class RemoteControlEnableError(Exception):
    """The transport's typed ephemeral-enable error, before io::Error mapping."""

    def __init__(self, reason: Literal["unavailable", "disabledByRequirements", "authenticationChanged"], message: str):
        if reason not in {"unavailable", "disabledByRequirements", "authenticationChanged"}:
            raise ValueError("Invalid remote-control enable error reason")
        super().__init__(message)
        self.reason = reason


def _invalid(message: str) -> JsonRpcError:
    return JsonRpcError(INVALID_REQUEST, message)


def _optional(params: dict[str, Any], field: str, kind: type, *, nullable: bool = False, default: Any = None) -> Any:
    if field not in params:
        return default
    value = params[field]
    if nullable and value is None:
        return None
    if type(value) is not kind:
        raise _invalid(f"Invalid request: remoteControl {field} has an invalid type")
    return value


def _required_string(params: dict[str, Any], field: str) -> str:
    if field not in params or not isinstance(params[field], str):
        raise _invalid(f"Invalid request: remoteControl requires string {field}")
    return params[field]


def normalize_params(operation: str, params: dict[str, Any]) -> dict[str, Any]:
    # These remote schemas allow unknown fields, unlike userVerification schemas.
    if operation in {"enable", "disable"}:
        return {"ephemeral": _optional(params, "ephemeral", bool, default=False)}
    if operation == "pairing/start":
        return {"manualCode": _optional(params, "manualCode", bool, default=False)}
    if operation == "pairing/status":
        return {field: _optional(params, field, str, nullable=True) for field in ("pairingCode", "manualPairingCode")}
    if operation == "client/list":
        result = {
            "environmentId": _required_string(params, "environmentId"),
            "cursor": _optional(params, "cursor", str, nullable=True),
            "limit": _optional(params, "limit", int, nullable=True),
            "order": _optional(params, "order", str, nullable=True),
        }
        if result["limit"] is not None and not 0 <= result["limit"] < 1 << 32:
            raise _invalid("Invalid request: remoteControl limit is outside u32")
        if result["order"] not in {None, "asc", "desc"}:
            raise _invalid("Invalid request: remoteControl order must be asc or desc")
        return result
    if operation == "client/revoke":
        return {field: _required_string(params, field) for field in ("environmentId", "clientId")}
    return {}


def status_response(value: Any) -> dict[str, Any]:
    if not isinstance(value, Mapping) or value.get("status") not in {"disabled", "connecting", "connected", "errored"}:
        raise JsonRpcError(INTERNAL_ERROR, "Invalid remote-control status from transport owner")
    for field in ("serverName", "installationId"):
        if not isinstance(value.get(field), str):
            raise JsonRpcError(INTERNAL_ERROR, f"Invalid remote-control {field} from transport owner")
    if value.get("environmentId") is not None and not isinstance(value["environmentId"], str):
        raise JsonRpcError(INTERNAL_ERROR, "Invalid remote-control environmentId from transport owner")
    return {field: value.get(field) for field in ("status", "serverName", "installationId", "environmentId")}


def _response(operation: str, value: Any) -> dict[str, Any]:
    if operation in {"status/read", "enable", "disable"}:
        return status_response(value)
    if operation == "client/revoke":
        return {}
    if not isinstance(value, Mapping):
        raise JsonRpcError(INTERNAL_ERROR, "Invalid remote-control response from transport owner")
    if operation == "pairing/start":
        if any(not isinstance(value.get(field), str) for field in ("pairingCode", "environmentId")) or type(value.get("expiresAt")) is not int or not -(1 << 63) <= value["expiresAt"] < (1 << 63):
            raise JsonRpcError(INTERNAL_ERROR, "Invalid remote-control pairing response from transport owner")
        if value.get("manualPairingCode") is not None and not isinstance(value["manualPairingCode"], str):
            raise JsonRpcError(INTERNAL_ERROR, "Invalid remote-control manual pairing code from transport owner")
        return {field: value.get(field) for field in ("pairingCode", "manualPairingCode", "environmentId", "expiresAt")}
    if operation == "pairing/status":
        if type(value.get("claimed")) is not bool:
            raise JsonRpcError(INTERNAL_ERROR, "Invalid remote-control pairing status from transport owner")
        return {"claimed": value["claimed"]}
    data = value.get("data")
    cursor = value.get("nextCursor")
    if not isinstance(data, list) or cursor is not None and not isinstance(cursor, str):
        raise JsonRpcError(INTERNAL_ERROR, "Invalid remote-control client list from transport owner")
    clients = []
    fields = ("displayName", "deviceType", "platform", "osVersion", "deviceModel", "appVersion")
    for client in data:
        if not isinstance(client, Mapping) or not isinstance(client.get("clientId"), str):
            raise JsonRpcError(INTERNAL_ERROR, "Invalid remote-control client from transport owner")
        if any(client.get(field) is not None and not isinstance(client[field], str) for field in fields) or client.get("lastSeenAt") is not None and (type(client["lastSeenAt"]) is not int or not -(1 << 63) <= client["lastSeenAt"] < (1 << 63)):
            raise JsonRpcError(INTERNAL_ERROR, "Invalid remote-control client metadata from transport owner")
        clients.append({field: client.get(field) for field in ("clientId", *fields, "lastSeenAt")})
    return {"data": clients, "nextCursor": cursor}


async def dispatch_remote_control(handle: RemoteControlHandle | None, operation: str, params: dict[str, Any], client_name: str | None) -> dict[str, Any]:
    params = normalize_params(operation, params)
    # The processor validates code choice before obtaining its optional handle.
    if operation == "pairing/status":
        codes = [params[field] is not None for field in ("pairingCode", "manualPairingCode")]
        if all(codes):
            raise _invalid("remoteControl/pairing/status accepts either pairingCode or manualPairingCode, not both")
        if not any(codes):
            raise _invalid("remoteControl/pairing/status requires pairingCode or manualPairingCode")
    if handle is None:
        raise JsonRpcError(INTERNAL_ERROR, "remote control is unavailable for this app-server")
    try:
        allowed = handle.ensure_remote_control_allowed()
        if inspect.isawaitable(allowed):
            await allowed
    except OSError as exc:
        # The processor's handle() maps managed requirements independently of
        # the operation-specific transport errors below.
        raise JsonRpcError(INVALID_REQUEST, str(exc)) from None
    try:
        if operation == "status/read":
            outcome = handle.status()
        elif operation in {"enable", "disable"}:
            outcome = getattr(handle, operation + "_ephemeral")() if params["ephemeral"] else getattr(handle, operation)(client_name)
        elif operation == "pairing/start":
            outcome = handle.start_pairing(params, client_name)
        else:
            if operation in {"client/list", "client/revoke"}:
                if not params["environmentId"]:
                    raise _invalid(f"remote control client {operation.split('/')[1]} requires environmentId")
                if operation == "client/list" and params["limit"] is not None and not 1 <= params["limit"] <= 100:
                    raise _invalid("remote control client list limit must be between 1 and 100")
                if operation == "client/revoke" and not params["clientId"]:
                    raise _invalid("remote control client revoke requires clientId")
            target = {"pairing/status": "pairing_status", "client/list": "list_clients", "client/revoke": "revoke_client"}[operation]
            outcome = getattr(handle, target)(params)
        if inspect.isawaitable(outcome):
            outcome = await outcome
        return _response(operation, outcome)
    except RemoteControlEnableError as exc:
        code = INVALID_REQUEST if operation == "enable" and params["ephemeral"] and exc.reason != "authenticationChanged" else INTERNAL_ERROR
        raise JsonRpcError(code, str(exc)) from None
    except OSError as exc:
        user_errors = set()
        if operation.startswith("client/"):
            user_errors = {errno.ENOENT, errno.EACCES, errno.EPERM, errno.EINVAL, errno.EAGAIN}
        elif operation.startswith("pairing/"):
            user_errors = {errno.EINVAL}
        elif operation in {"enable", "disable"} and not params["ephemeral"]:
            user_errors = {errno.ENOENT, errno.EACCES, errno.EPERM}
        raise JsonRpcError(INVALID_REQUEST if exc.errno in user_errors else INTERNAL_ERROR, str(exc)) from None
