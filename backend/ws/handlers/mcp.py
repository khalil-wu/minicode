from __future__ import annotations

import asyncio
import logging
import math
import time
import uuid
from dataclasses import dataclass, replace
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, TYPE_CHECKING
from urllib.parse import urlsplit

from backend.agent.message import AgentEvent
from backend.api.i18n import session_locale, t_api
from backend.async_cleanup import cancel_and_retire, to_thread_cancel_safe
from backend.atomic_io import await_task_despite_cancellation
from backend.cancellation_signal import CancellationSignal
from backend.mcp.manager import MCPManagerReloadError
from backend.secret_redaction import redact_secrets
from backend.services.mcp_service import (
    MCPServiceError,
    MCPConfigApplyError,
    MCPInventoryServiceError,
    add_mcp_server,
    approve_project_mcp,
    get_mcp_status,
    list_mcp_inventory,
    login_mcp_server,
    logout_mcp_server,
    remove_mcp_server,
    reject_project_mcp,
    restart_mcp_server,
    _require_connectable_server,
    toggle_mcp_server,
    update_mcp_server,
)
from backend.ws.command_results import emit_command_error
from backend.ws.mcp_projection import send_mcp_projection

if TYPE_CHECKING:
    from backend.services.scheduler_service import SchedulerOperationResult
    from backend.ws.handler import WebSocketSession

logger = logging.getLogger(__name__)


def _session_mcp_manager(session: "WebSocketSession") -> Any:
    manager = session.mcp_manager
    if manager is None:
        raise MCPServiceError("MCP manager is not available for this conversation yet")
    return manager


def _command_mcp_manager(session: "WebSocketSession", data: dict[str, Any]) -> Any | None:
    if (
        "owner_conversation_id" in data
        or "ownerConversationId" in data
        or "conversation_id" in data
        or "execution_cwd" in data
        or "workspace_root" in data
        or "workspace" in data
    ):
        from backend.ws.command_scope import _same_workspace, resolve_command_scope

        manager = getattr(session, "mcp_manager", None)
        manager_root = str(getattr(manager, "workspace_root", "") or "").strip()
        if hasattr(session, "resolve_requested_workspace") and hasattr(session, "session_lifecycle"):
            try:
                scope = resolve_command_scope(session, data, require_conversation=False)
            except ValueError as exc:
                raise MCPServiceError(str(exc)) from exc
            resolved_root = str(
                data.get("execution_cwd")
                or data.get("workspace_root")
                or data.get("workspace")
                or scope.workspace_root
                or ""
            ).strip()
            if resolved_root and manager_root and not _same_workspace(resolved_root, manager_root):
                raise MCPServiceError(
                    "Command workspace owner is stale; switch back to the originating workspace and retry"
                )
        else:
            requested_conversation_id = str(
                data.get("owner_conversation_id")
                or data.get("ownerConversationId")
                or data.get("conversation_id")
                or ""
            ).strip()
            active_conversation_id = str(getattr(session, "active_conversation_id", "") or "").strip()
            if requested_conversation_id and requested_conversation_id != active_conversation_id:
                raise MCPServiceError(
                    "Command conversation owner is stale; switch back to the originating conversation and retry"
                )
            requested_root = str(
                data.get("execution_cwd")
                or data.get("workspace_root")
                or data.get("workspace")
                or ""
            ).strip()
            if requested_root and manager_root and not _same_workspace(requested_root, manager_root):
                raise MCPServiceError(
                    "Command workspace owner is stale; switch back to the originating workspace and retry"
                )
    return _session_mcp_manager(session)


async def _reload_other_mcp_managers(manager: Any) -> None:
    from backend.api import _state

    bootstrap = getattr(_state, "bootstrap", None)
    reload_managers = getattr(bootstrap, "reload_mcp_managers", None)
    if callable(reload_managers):
        await reload_managers(exclude=manager)


class _ProviderOAuthCallbacks:
    """Project MiniCode provider auth interactions onto one owner-scoped WS lane."""

    _PROMPT_TIMEOUT_SECONDS = 300.0
    _TEXT_LIMIT = 8_192
    _URL_LIMIT = 4_096
    _MAX_LINKS = 16
    _MAX_OPTIONS = 64

    def __init__(
        self,
        session: "WebSocketSession",
        conversation_id: str,
        provider: str,
    ) -> None:
        self.session = session
        self.conversation_id = conversation_id
        self.provider = str(provider or "").strip()
        if not self.conversation_id or not self.provider:
            raise ValueError("OAuth callbacks require a conversation owner and provider")
        self._abort_event = asyncio.Event()
        self.signal = CancellationSignal(self._abort_event)
        self._notification_tasks: set[asyncio.Task[None]] = set()
        self._closed = False

    @classmethod
    def _text(
        cls,
        value: Any,
        *,
        field: str,
        required: bool = False,
        limit: int | None = None,
    ) -> str:
        if value is None:
            if required:
                raise ValueError(f"OAuth {field} is required")
            return ""
        if not isinstance(value, str):
            raise ValueError(f"OAuth {field} must be a string")
        text = value.strip()
        if required and not text:
            raise ValueError(f"OAuth {field} is required")
        maximum = cls._TEXT_LIMIT if limit is None else limit
        if len(text) > maximum:
            raise ValueError(f"OAuth {field} exceeds {maximum} characters")
        return text

    @classmethod
    def _http_url(cls, value: Any, *, field: str) -> str:
        url = cls._text(value, field=field, required=True, limit=cls._URL_LIMIT)
        if any(
            character.isspace() or ord(character) < 0x20 or ord(character) == 0x7F
            for character in url
        ):
            raise ValueError(f"OAuth {field} must not contain whitespace or control characters")
        try:
            parsed = urlsplit(url)
            hostname = parsed.hostname
            parsed.port
        except ValueError as exc:
            raise ValueError(f"OAuth {field} must be a valid absolute HTTP(S) URL") from exc
        if (
            parsed.scheme.lower() not in {"http", "https"}
            or not hostname
            or parsed.username is not None
            or parsed.password is not None
        ):
            raise ValueError(f"OAuth {field} must be an absolute HTTP(S) URL")
        return url

    @classmethod
    def _display_text(
        cls,
        value: Any,
        *,
        field: str,
        required: bool = False,
        limit: int | None = None,
    ) -> str:
        return redact_secrets(
            cls._text(value, field=field, required=required, limit=limit)
        )

    @staticmethod
    def _positive_number(value: Any, *, field: str) -> int | float:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError(f"OAuth {field} must be a positive number")
        number = float(value)
        if not math.isfinite(number) or number <= 0:
            raise ValueError(f"OAuth {field} must be a positive number")
        return int(number) if number.is_integer() else number

    @staticmethod
    def _mapping(payload: Any, *, description: str) -> dict[str, Any]:
        if not isinstance(payload, Mapping):
            raise ValueError(f"OAuth {description} must be an object")
        return dict(payload)

    def _assert_owner(self) -> None:
        active = str(getattr(self.session, "active_conversation_id", "") or "").strip()
        if active != self.conversation_id:
            raise RuntimeError("OAuth login owner conversation is no longer active")

    def _schedule_notification(
        self,
        event_type: str,
        data: dict[str, Any],
    ) -> asyncio.Task[None]:
        if self._closed:
            raise RuntimeError("OAuth callback interaction is closed")
        task = asyncio.create_task(
            self._emit(event_type, data),
            name=f"provider-oauth-notify:{self.provider}:{event_type}",
        )
        self._notification_tasks.add(task)
        return task

    def notify(self, payload: Any) -> asyncio.Task[None]:
        raw = self._mapping(payload, description="notification")
        event_type = self._text(raw.get("type"), field="notification type", required=True, limit=64)
        if event_type == "auth_url":
            data = {"url": self._http_url(raw.get("url"), field="url")}
            instructions = self._display_text(
                raw.get("instructions"),
                field="instructions",
            )
            if instructions:
                data["instructions"] = instructions
            return self._schedule_notification("llm.provider.oauth.auth", data)
        if event_type == "device_code":
            data: dict[str, Any] = {
                "userCode": self._text(
                    raw.get("user_code"),
                    field="user_code",
                    required=True,
                    limit=512,
                ),
                "verificationUri": self._http_url(
                    raw.get("verification_uri"),
                    field="verification_uri",
                ),
            }
            for source, target in (
                ("interval_seconds", "intervalSeconds"),
                ("expires_in_seconds", "expiresInSeconds"),
            ):
                value = raw.get(source)
                if value is not None:
                    data[target] = self._positive_number(value, field=source)
            return self._schedule_notification(
                "llm.provider.oauth.device_code",
                data,
            )
        if event_type == "progress":
            return self._schedule_notification(
                "llm.provider.oauth.progress",
                {
                    "message": self._display_text(
                        raw.get("message"),
                        field="message",
                        required=True,
                    )
                },
            )
        if event_type == "info":
            data: dict[str, Any] = {
                "message": self._display_text(raw.get("message"), field="message", required=True),
            }
            raw_links = raw.get("links")
            if raw_links is not None:
                if (
                    not isinstance(raw_links, Sequence)
                    or isinstance(raw_links, (str, bytes, bytearray))
                    or len(raw_links) > self._MAX_LINKS
                ):
                    raise ValueError("OAuth info links must be a bounded array")
                links: list[dict[str, str]] = []
                for index, item in enumerate(raw_links):
                    link = self._mapping(item, description=f"info link {index}")
                    projected = {"url": self._http_url(link.get("url"), field=f"links[{index}].url")}
                    label = self._display_text(
                        link.get("label"),
                        field=f"links[{index}].label",
                        limit=512,
                    )
                    if label:
                        projected["label"] = label
                    links.append(projected)
                data["links"] = links
            return self._schedule_notification("llm.provider.oauth.info", data)
        raise ValueError(f"Unsupported OAuth notification type: {event_type}")

    def _normalize_prompt(self, payload: Any) -> dict[str, Any]:
        raw = self._mapping(payload, description="prompt")
        prompt_type = self._text(
            raw.get("type", "text"),
            field="prompt type",
            required=True,
            limit=32,
        )
        if prompt_type not in {"text", "secret", "select", "manual_code"}:
            raise ValueError(f"Unsupported OAuth prompt type: {prompt_type}")
        message = self._display_text(
            raw.get("message"),
            field="prompt message",
            required=True,
        )
        placeholder = self._display_text(
            raw.get("placeholder"),
            field="placeholder",
            limit=1_024,
        )
        allow_empty_raw = raw.get("allow_empty", False)
        if not isinstance(allow_empty_raw, bool):
            raise ValueError("OAuth allow_empty must be a boolean")
        normalized: dict[str, Any] = {
            "prompt_type": prompt_type,
            "message": message,
            "allow_empty": allow_empty_raw if prompt_type in {"text", "secret", "manual_code"} else False,
            "signal": raw.get("signal"),
        }
        if placeholder:
            normalized["placeholder"] = placeholder
        if prompt_type == "select":
            raw_options = raw.get("options")
            if (
                not isinstance(raw_options, Sequence)
                or isinstance(raw_options, (str, bytes, bytearray))
                or not raw_options
                or len(raw_options) > self._MAX_OPTIONS
            ):
                raise ValueError("OAuth select options must be a non-empty bounded array")
            options: list[dict[str, str]] = []
            seen_ids: set[str] = set()
            for index, item in enumerate(raw_options):
                option = self._mapping(item, description=f"select option {index}")
                option_id = self._text(
                    option.get("id"),
                    field=f"options[{index}].id",
                    required=True,
                    limit=512,
                )
                if option_id in seen_ids:
                    raise ValueError(f"OAuth select option id is duplicated: {option_id}")
                seen_ids.add(option_id)
                projected = {
                    "id": option_id,
                    "label": self._display_text(
                        option.get("label"),
                        field=f"options[{index}].label",
                        required=True,
                        limit=1_024,
                    ),
                }
                description = self._display_text(
                    option.get("description"),
                    field=f"options[{index}].description",
                    limit=2_048,
                )
                if description:
                    projected["description"] = description
                options.append(projected)
            normalized["options"] = options
        return normalized

    @staticmethod
    async def _wait_for_abort_signal(signal: CancellationSignal) -> None:
        await signal.wait()

    async def prompt(self, payload: Any) -> str:
        if self._closed:
            raise RuntimeError("OAuth callback interaction is closed")
        prompt = self._normalize_prompt(payload)
        signal = prompt["signal"]
        if signal is not None and not isinstance(signal, CancellationSignal):
            raise ValueError("OAuth prompt signal must be a MiniCode CancellationSignal")
        request_id = f"llm-oauth-{uuid.uuid4().hex}"
        future = asyncio.get_running_loop().create_future()
        self._assert_owner()
        expires_at = int(time.time() * 1000) + int(self._PROMPT_TIMEOUT_SECONDS * 1_000)
        request: dict[str, Any] = {
            "subtype": "provider_auth_prompt",
            "prompt": prompt["message"],
            "provider": self.provider,
            "prompt_type": prompt["prompt_type"],
            "allow_empty": prompt["allow_empty"],
            "allow_custom": prompt["prompt_type"] != "select",
        }
        if prompt.get("placeholder"):
            request["placeholder"] = prompt["placeholder"]
        if prompt.get("options"):
            request["options"] = prompt["options"]
        control_payload = {
            "type": "control_request",
            "request_id": request_id,
            "conversation_id": self.conversation_id,
            "timeout_seconds": self._PROMPT_TIMEOUT_SECONDS,
            "expires_at": expires_at,
            "request": request,
        }
        wait_state = self.session.turn_wait_state
        pending_payloads = wait_state.pending_approval_payloads
        wait_state.register_waiter(
            request_id,
            future,
            kind="provider_oauth",
        )
        pending_payloads[request_id] = control_payload
        notification_claim = wait_state.approval_notification_claim(request_id)
        abort_waiters: list[asyncio.Task[None]] = [
            asyncio.create_task(
                self._abort_event.wait(),
                name=f"provider-oauth-login-abort:{request_id}",
            ),
        ]
        if signal is not None:
            abort_waiters.append(asyncio.create_task(
                self._wait_for_abort_signal(signal),
                name=f"provider-oauth-prompt-abort:{request_id}",
            ))
        try:
            sent = await self.session.send_payload(
                control_payload,
                log_context="llm.provider.oauth.prompt",
            )
            if not sent:
                raise ConnectionError("OAuth prompt could not be delivered to the owning session")
            done, _pending_waiters = await asyncio.wait(
                [future, *abort_waiters],
                timeout=self._PROMPT_TIMEOUT_SECONDS,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if not done:
                raise asyncio.TimeoutError
            if future not in done:
                raise asyncio.CancelledError("OAuth prompt was aborted")
            response = future.result()
            if isinstance(response, dict) and str(response.get("action") or "").lower() in {
                "cancel",
                "deny",
                "reject",
            }:
                await self.session.emit_approval_cancelled_once(
                    [request_id],
                    reason="provider_auth_rejected",
                    conversation_id=self.conversation_id,
                    notification_claims={request_id: notification_claim},
                )
                raise PermissionError("OAuth prompt was cancelled by the user")
            if isinstance(response, dict):
                answer = response["answer"] if "answer" in response else response.get("value")
            else:
                answer = response
            if answer is None:
                answer = ""
            if not isinstance(answer, (str, int, float, bool)):
                raise ValueError("OAuth prompt response must be a scalar value")
            answer_text = str(answer)
            if not prompt["allow_empty"] and not answer_text:
                raise ValueError("OAuth prompt response must not be empty")
            if prompt["prompt_type"] == "select":
                option_ids = {option["id"] for option in prompt.get("options", [])}
                if answer_text not in option_ids:
                    raise ValueError("OAuth select response does not match an offered option id")
            await self.session.emit_approval_cancelled_once(
                [request_id],
                reason="provider_auth_resolved",
                conversation_id=self.conversation_id,
                notification_claims={request_id: notification_claim},
            )
            return answer_text
        except asyncio.TimeoutError:
            await self.session.emit_approval_cancelled_once(
                [request_id],
                reason="provider_auth_timeout",
                conversation_id=self.conversation_id,
                notification_claims={request_id: notification_claim},
            )
            raise
        except asyncio.CancelledError:
            await self.session.emit_approval_cancelled_once(
                [request_id],
                reason="provider_auth_cancelled",
                conversation_id=self.conversation_id,
                notification_claims={request_id: notification_claim},
            )
            raise
        except PermissionError:
            # The reject branch above already emitted provider_auth_rejected;
            # re-raise without the duplicate failed terminal event.
            raise
        except Exception:
            await self.session.emit_approval_cancelled_once(
                [request_id],
                reason="provider_auth_failed",
                conversation_id=self.conversation_id,
                notification_claims={request_id: notification_claim},
            )
            raise
        finally:
            for waiter in abort_waiters:
                if not waiter.done():
                    waiter.cancel()
            if abort_waiters:
                await asyncio.gather(*abort_waiters, return_exceptions=True)
            wait_state.remove_waiter(request_id)
            pending_payloads.pop(request_id, None)

    async def _emit(self, event_type: str, data: dict[str, Any]) -> None:
        self._assert_owner()
        sent = await self.session.send_payload(
            {
                "type": event_type,
                "conversation_id": self.conversation_id,
                "provider": self.provider,
                **data,
            },
            log_context=event_type,
        )
        if not sent:
            raise ConnectionError(f"OAuth event {event_type} could not be delivered")

    async def drain(self) -> None:
        self._assert_owner()
        await self._drain_notifications(raise_errors=True)
        self._assert_owner()

    async def _drain_notifications(self, *, raise_errors: bool) -> None:
        tasks = tuple(self._notification_tasks)
        self._notification_tasks.clear()
        if not tasks:
            return
        results = await asyncio.gather(*tasks, return_exceptions=True)
        if not raise_errors:
            return
        for result in results:
            if isinstance(result, asyncio.CancelledError):
                raise result
            if isinstance(result, Exception):
                raise result

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._abort_event.set()
        await self._drain_notifications(raise_errors=False)


@dataclass
class _MCPInventoryOperation:
    server_name: str
    task: asyncio.Task[dict[str, Any]]
    cancelled: asyncio.Event


def _mcp_inventory_tasks(session: "WebSocketSession") -> dict[str, _MCPInventoryOperation]:
    tasks = getattr(session, "_mcp_inventory_tasks", None)
    if not isinstance(tasks, dict):
        tasks = {}
        setattr(session, "_mcp_inventory_tasks", tasks)
    return tasks


def _server_status_entry(servers: Any, name: str) -> dict[str, Any] | None:
    """Find one server's status projection in an ``mcp_status`` server list.

    The connection verdict is the whole point of an MCP control-plane command:
    without it a server that failed to connect produced a bare ``level="info"``
    result indistinguishable from a successful one.
    """

    wanted = str(name or "").strip()
    if not wanted or not isinstance(servers, list):
        return None
    for entry in servers:
        if isinstance(entry, dict) and str(entry.get("name") or "").strip() == wanted:
            return entry
    return None


def _mcp_command_result_data(
    session: "WebSocketSession",
    refreshed: bool,
    *,
    name: str,
    notice: str = "",
    status: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Return MCP control-plane feedback without writing into the transcript."""

    data: dict[str, Any] = {"name": name}
    if notice:
        data["notice"] = notice
    if status:
        data["connection_status"] = str(status.get("status") or "")
        if status.get("error"):
            data["connection_error"] = str(status["error"])
    if refreshed:
        return data
    has_active_run = getattr(session, "_has_active_run", None)
    if callable(has_active_run) and has_active_run():
        data["tool_availability"] = "next_turn"
    return data


async def handle_mcp_list(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    try:
        manager = _command_mcp_manager(session, data)
        servers = get_mcp_status(manager)
    except MCPServiceError as exc:
        await emit_command_error(session, "mcp.list", exc)
        return True
    await send_mcp_projection(session, manager,
        {"type": "mcp_status", "servers": servers},
    )
    await session.send_event(AgentEvent.command_result("mcp.list", ""))
    return True


async def handle_mcp_inventory_list(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    """Run the standard MCP inventory methods only for an explicit UI request."""

    server_name = str(data.get("name") or "").strip()
    operation_id = str(data.get("operation_id") or "").strip()
    if not server_name:
        await emit_command_error(
            session,
            "mcp.inventory.list",
            "MCP server name is required",
            data={"error_code": "invalid_request", "recoverable": False},
        )
        return True
    if not operation_id:
        await emit_command_error(
            session,
            "mcp.inventory.list",
            "MCP inventory operation ID is required",
            data={"error_code": "invalid_request", "recoverable": False},
        )
        return True

    tasks = _mcp_inventory_tasks(session)
    if operation_id in tasks:
        await emit_command_error(
            session,
            "mcp.inventory.list",
            "MCP inventory operation is already running",
            data={
                "operation_id": operation_id,
                "name": server_name,
                "error_code": "operation_conflict",
                "recoverable": True,
            },
        )
        return True

    try:
        manager = _command_mcp_manager(session, data)
    except MCPServiceError as exc:
        await emit_command_error(session, "mcp.inventory.list", exc)
        return True
    task = asyncio.create_task(
        list_mcp_inventory(manager, server_name, cleanup_tasks=session.cleanup_tasks),
        name=f"mcp-inventory:{server_name}:{operation_id}",
    )
    operation = _MCPInventoryOperation(server_name, task, asyncio.Event())
    tasks[operation_id] = operation

    def settled(completed: asyncio.Task[dict[str, Any]]) -> None:
        if tasks.get(operation_id) is operation:
            tasks.pop(operation_id)

    task.add_done_callback(settled)
    cancellation = asyncio.create_task(operation.cancelled.wait())
    try:
        await asyncio.wait({task, cancellation}, return_when=asyncio.FIRST_COMPLETED)
        if operation.cancelled.is_set():
            await emit_command_error(
                session, "mcp.inventory.list", "MCP inventory request was cancelled",
                data={"operation_id": operation_id, "name": server_name,
                      "error_code": "cancelled", "recoverable": True},
            )
        else:
            inventory = task.result()
            await session.send_event(AgentEvent.command_result(
                "mcp.inventory.list", "", data={"operation_id": operation_id, "inventory": inventory},
            ))
    except MCPInventoryServiceError as exc:
        await emit_command_error(
            session,
            "mcp.inventory.list",
            exc,
            data={
                "operation_id": operation_id,
                "name": server_name,
                "error_code": exc.code,
                "recoverable": exc.recoverable,
                **exc.details,
            },
        )
    except Exception as exc:
        logger.exception("Unexpected MCP inventory failure for %s", server_name)
        await emit_command_error(
            session,
            "mcp.inventory.list",
            exc,
            data={
                "operation_id": operation_id,
                "name": server_name,
                "error_code": "internal_error",
                "recoverable": True,
            },
        )
    finally:
        cancellation.cancel()
        await asyncio.gather(cancellation, return_exceptions=True)
        cancel_and_retire(task, owner=session.cleanup_tasks)
    return True


async def handle_mcp_inventory_cancel(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    operation_id = str(data.get("operation_id") or "").strip()
    server_name = str(data.get("name") or "").strip()
    if not operation_id:
        await emit_command_error(
            session,
            "mcp.inventory.cancel",
            "MCP inventory operation ID is required",
            data={"error_code": "invalid_request", "recoverable": False},
        )
        return True

    operation = _mcp_inventory_tasks(session).get(operation_id)
    if operation is not None and server_name and operation.server_name != server_name:
        await emit_command_error(session, "mcp.inventory.cancel", "MCP inventory operation belongs to another server",
            data={"operation_id": operation_id, "name": server_name,
                  "error_code": "operation_owner_mismatch", "recoverable": False})
        return True
    cancelled = bool(operation is not None and not operation.task.done())
    if cancelled:
        operation.cancelled.set()
        cancel_and_retire(operation.task, owner=session.cleanup_tasks)
        await asyncio.sleep(0)
    await session.send_event(
        AgentEvent.command_result(
            "mcp.inventory.cancel",
            "",
            data={
                "operation_id": operation_id,
                "name": server_name,
                "cancelled": cancelled,
                **({"cleanup_pending": True} if cancelled and not operation.task.done() else {}),
            },
        )
    )
    return True


async def _run_mcp_server_command(
    session: "WebSocketSession",
    data: dict[str, Any],
    *,
    command: str,
    invoke: Any,
    reload_other_managers: bool = False,
    error_template: str | None = None,
    notice: str = "",
) -> bool:
    """Shared body for the mcp.{add,remove,restart,update,toggle} commands.

    Persisted configuration and runtime application are distinct outcomes.
    Reconcile all affected owners before reporting partial runtime failures,
    and publish only the manager's actual status snapshot.
    """
    configuration_command = command in {"mcp.add", "mcp.update", "mcp.remove", "mcp.toggle",
        "mcp.project.approve", "mcp.project.approve_all", "mcp.project.reject"}
    runtime_errors: list[dict[str, str]] = []
    servers = None
    configuration_changed = True
    try:
        manager = _command_mcp_manager(session, data)
        servers = await invoke(manager, data)
        configuration_changed = command != "mcp.update" or servers is not None
    except MCPConfigApplyError as exc:
        runtime_errors.append({"phase": exc.phase, "message": str(exc)})
    except Exception as exc:
        error: BaseException | str = exc
        if error_template is not None:
            error = error_template.format(exc=exc)
        await emit_command_error(session, command, error,
            data={"configuration_saved": False} if configuration_command else {"runtime_applied": False})
        return True
    if reload_other_managers and configuration_changed:
        try:
            await _reload_other_mcp_managers(manager)
        except asyncio.CancelledError:
            if not configuration_command:
                raise
            runtime_errors.append({"phase": "reload_other_workspaces", "message": "Configuration was saved; workspace refresh was cancelled"})
        except MCPManagerReloadError as exc:
            runtime_errors.extend({"phase": "reload_other_workspaces", **failure} for failure in exc.failures)
        except Exception as exc:
            runtime_errors.append({"phase": "reload_other_workspaces", "message": str(exc)})
    refreshed = False
    if configuration_changed and session.mcp_manager is manager:
        try:
            refreshed = session.refresh_tool_registry_if_mcp_changed(allow_when_busy=False)
        except Exception as exc:
            runtime_errors.append({"phase": "tool_projection", "message": str(exc)})
    if servers is None:
        try:
            servers = get_mcp_status(manager)
        except Exception as exc:
            runtime_errors.append({"phase": "status_projection", "message": str(exc)})
    if servers is not None:
        try:
            await send_mcp_projection(session, manager, {"type": "mcp_status", "servers": servers})
        except asyncio.CancelledError:
            if not configuration_command:
                raise
            runtime_errors.append({"phase": "status_delivery", "message": "Configuration was saved; status projection was cancelled" if configuration_changed else "Status projection was cancelled"})
        except Exception as exc:
            runtime_errors.append({"phase": "status_delivery", "message": str(exc)})
    name = str(data.get("name") or data.get("original_name") or "").strip()
    status = _server_status_entry(servers, name)
    if not configuration_command and status is not None and str(status.get("status") or "") == "error":
        # A restart that settled in the error state is a failed runtime
        # update, not a success with an error attached to its data.
        runtime_errors.append({"phase": "connection",
            "message": str(status.get("error") or "MCP server failed to connect")})
    result_data = _mcp_command_result_data(session, refreshed, name=name, notice=notice, status=status)
    if configuration_command:
        result_data.update(configuration_saved=configuration_changed, runtime_applied=not runtime_errors)
    message = ""
    level = "info"
    if runtime_errors:
        result_data["runtime_errors"] = runtime_errors
        level = "warning" if configuration_command and configuration_changed else "error"
        prefix = "MCP configuration was saved, but its runtime update is incomplete" if configuration_command and configuration_changed else "MCP runtime update failed"
        message = prefix + ": " + "; ".join(error["message"] for error in runtime_errors)
    result = AgentEvent.command_result(command, message, level=level, data=result_data)
    if configuration_command:
        await await_task_despite_cancellation(asyncio.create_task(session.send_event(result)))
    else:
        await session.send_event(result)
    return True


async def handle_mcp_add(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _run_mcp_server_command(
        session,
        data,
        command="mcp.add",
        invoke=add_mcp_server,
        reload_other_managers=True,
        error_template="Failed to add MCP server: {exc}",
    )


async def handle_mcp_remove(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _run_mcp_server_command(
        session,
        data,
        command="mcp.remove",
        invoke=lambda mgr, payload: remove_mcp_server(mgr, payload.get("name", "")),
        reload_other_managers=True,
    )


async def handle_mcp_restart(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _run_mcp_server_command(
        session,
        data,
        command="mcp.restart",
        invoke=lambda mgr, payload: _restart_mcp_for_command(session, mgr, payload),
    )


def _mcp_command_conversation_id(session: "WebSocketSession", data: dict[str, Any]) -> str | None:
    conversation_id = str(
        data.get("owner_conversation_id")
        or data.get("ownerConversationId")
        or data.get("conversation_id")
        or getattr(session, "active_conversation_id", "")
        or ""
    ).strip()
    return conversation_id or None


def _target_thread_runtime(session: "WebSocketSession", conversation_id: str | None) -> Any | None:
    if not conversation_id:
        return None
    registry = getattr(session, "execution_contexts", None) or getattr(
        getattr(session, "ws_manager", None), "execution_contexts", None
    )
    if registry is None:
        return None
    context_for = getattr(registry, "context_for", None)
    if callable(context_for):
        context = context_for(conversation_id)
        if context is not None:
            host = getattr(context, "host", None)
            if host is not None and host is not session:
                return None
            return getattr(context, "thread_runtime", None)
    repo = getattr(session, "conversation_repo", None)
    store_fn = getattr(repo, "store_instance_id", None)
    store_id = store_fn() if callable(store_fn) else None
    thread_runtime_for = getattr(registry, "thread_runtime_for", None)
    if store_id and callable(thread_runtime_for):
        return thread_runtime_for(store_id, conversation_id)
    return None


async def _restart_mcp_for_command(
    session: "WebSocketSession",
    manager: Any,
    payload: dict[str, Any],
) -> list[dict[str, Any]]:
    server_name = str(payload.get("name") or "").strip()
    if not server_name:
        return await restart_mcp_server(manager, server_name)
    if callable(getattr(manager, "get_all_status", None)):
        _require_connectable_server(manager, server_name)
    thread_runtime = _target_thread_runtime(session, _mcp_command_conversation_id(session, payload))
    thread_error: Exception | None = None
    if thread_runtime is not None:
        try:
            mcp_connections = getattr(thread_runtime, "mcp_connections", None)
            if mcp_connections is not None:
                await mcp_connections.restart(server_name)
            if server_name == "node_repl":
                companions = getattr(thread_runtime, "node_repl_companions", None)
                if companions is not None:
                    await companions.retire()
            elif server_name == "cua_repl":
                companions = getattr(thread_runtime, "cua_repl_companions", None)
                if companions is not None:
                    await companions.retire()
        except Exception as exc:
            thread_error = exc
    servers = await restart_mcp_server(manager, server_name)
    if thread_error is not None:
        raise MCPConfigApplyError("thread_runtime_restart", thread_error) from thread_error
    return servers


async def _handle_project_mcp_decision(
    session: "WebSocketSession",
    data: dict[str, Any],
    *,
    command: str,
    approved: bool,
    approve_all: bool = False,
) -> bool:
    from backend.ws.command_scope import resolve_command_scope

    try:
        scope = resolve_command_scope(session, data)
    except ValueError as exc:
        await emit_command_error(session, command, exc, data={"configuration_saved": False})
        return True

    async def invoke(manager: Any, payload: dict[str, Any]) -> Any:
        if approved:
            return await approve_project_mcp(
                manager,
                str(payload.get("name") or ""),
                workspace_root=scope.workspace_root,
                approve_all=approve_all,
            )
        return await reject_project_mcp(manager, str(payload.get("name") or ""), workspace_root=scope.workspace_root)

    return await _run_mcp_server_command(session, data, command=command, invoke=invoke,
        notice=f"Project MCP decision saved to {scope.workspace_root}")


async def handle_mcp_project_approve(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_project_mcp_decision(
        session,
        data,
        command="mcp.project.approve",
        approved=True,
    )


async def handle_mcp_project_approve_all(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_project_mcp_decision(
        session,
        data,
        command="mcp.project.approve_all",
        approved=True,
        approve_all=True,
    )


async def handle_mcp_project_reject(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_project_mcp_decision(
        session,
        data,
        command="mcp.project.reject",
        approved=False,
    )


# ---------------------------------------------------------------------------
# Env vault handlers
# ---------------------------------------------------------------------------


async def handle_env_list(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.env_vault_service import list_env_entries

    await session.send_payload(
        {"type": "env.list", "entries": list_env_entries().entries},
        log_context="env.list",
    )
    await session.send_event(AgentEvent.command_result("env.list", "", level="success"))
    return True


async def handle_env_set(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.env_vault_service import EnvVaultServiceError, set_env_entry

    try:
        result = set_env_entry(data)
    except EnvVaultServiceError as exc:
        await emit_command_error(session, "env.set", exc)
        return True
    await session.send_payload(
        {"type": "env.list", "entries": result.entries},
        log_context="env.list",
    )
    await session.send_event(
        AgentEvent.command_result("env.set", "", data={"name": str(data.get("name", "")).strip()})
    )
    return True


async def handle_env_delete(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.env_vault_service import EnvVaultServiceError, delete_env_entry

    try:
        result = delete_env_entry(data)
    except EnvVaultServiceError as exc:
        await emit_command_error(session, "env.delete", exc)
        return True
    await session.send_payload(
        {"type": "env.list", "entries": result.entries},
        log_context="env.list",
    )
    await session.send_event(
        AgentEvent.command_result("env.delete", "", data={"name": str(data.get("name", "")).strip()})
    )
    return True


# ---------------------------------------------------------------------------
# Scheduler handlers
# ---------------------------------------------------------------------------


def _get_scheduler(session):
    """Get the shared TaskScheduler from bootstrap state."""
    from backend.services.scheduler_service import get_scheduler_from_bootstrap

    return get_scheduler_from_bootstrap()


def _validate_global_scheduler_workspace_root(
    raw_root: str,
    *,
    scheduler: Any = None,
) -> str:
    cleaned = raw_root.strip()
    if not cleaned:
        return ""
    if "\x00" in cleaned:
        raise ValueError("Invalid scheduler workspace root")
    candidate = Path(cleaned).expanduser()
    if not candidate.is_absolute():
        raise ValueError("Global scheduler workspace root must be an absolute path")
    if candidate.is_dir():
        return cleaned
    # Allow operating on an already-persisted task root even if its directory was later removed.
    if scheduler is not None:
        try:
            from backend.tasks.scheduler import _normalize_workspace_root

            normalized = _normalize_workspace_root(cleaned)
            existing_roots = {
                str(task.get("workspace_root") or "")
                for task in scheduler.list_tasks()
                if isinstance(task, Mapping)
            }
            if normalized in existing_roots or cleaned in existing_roots:
                return cleaned
        except Exception:
            pass
    raise ValueError(f"Scheduler workspace root does not exist: {cleaned}")


def _scheduler_command_scope(
    session: "WebSocketSession",
    data: dict[str, Any],
    *,
    scheduler: Any = None,
    require_root: bool = False,
):
    from backend.ws.command_scope import CommandScope, resolve_resource_command_scope

    if data.get("scheduler_scope") == "global":
        root_key: str | None = None
        raw_root: Any = None
        for key in ("task_workspace_root", "execution_workspace_root", "workspace_root", "projectless_base"):
            if key in data:
                root_key = key
                raw_root = data[key]
                break
        if root_key is None:
            if require_root:
                raise ValueError("task_workspace_root is required for global scheduler commands")
            task_root = ""
        else:
            if not isinstance(raw_root, str):
                raise ValueError(f"{root_key} must be a string")
            task_root = _validate_global_scheduler_workspace_root(raw_root, scheduler=scheduler)
        return CommandScope("", task_root, str(data.get("client_command_id") or ""))

    return resolve_resource_command_scope(session, data)


def _scheduler_snapshot_payload(result: Any, scope: Any) -> dict[str, Any]:
    return scope.apply({"type": "scheduler.list", "tasks": result.tasks, "runs": result.runs})


def _scheduler_storage_root(scope: Any, data: Mapping[str, Any]) -> str:
    if "task_workspace_root" in data:
        raw = data["task_workspace_root"]
        if not isinstance(raw, str):
            raise ValueError("task_workspace_root must be a string")
        return raw.strip()
    return scope.workspace_root


async def _send_scheduler_snapshot(session: "WebSocketSession", scheduler: Any, *, scope: Any, storage_root: str | None = None, publish: bool = True) -> SchedulerOperationResult:
    from backend.services.scheduler_service import list_scheduled_tasks

    projection = scope if storage_root is None else replace(scope, workspace_root=storage_root)
    result = await to_thread_cancel_safe(
        list_scheduled_tasks,
        scheduler,
        workspace_root=projection.workspace_root,
        target_conversation_id=scope.conversation_id if storage_root is None else None,
    )
    if publish:
        await session.send_payload(
            _scheduler_snapshot_payload(result, projection),
            log_context="scheduler.list",
        )
    return result


async def handle_scheduler_list(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    scheduler = _get_scheduler(session)
    if data.get("scheduler_scope") == "global":
        from backend.services.scheduler_service import list_scheduled_tasks

        result = await to_thread_cancel_safe(list_scheduled_tasks, scheduler)
        await session.send_event(AgentEvent.command_result("scheduler.list", "", level="success",
            data={"tasks": result.tasks, "runs": result.runs, "scheduler_scope": "global"}))
        return True
    try:
        scope = _scheduler_command_scope(session, data, scheduler=scheduler)
        storage_root = _scheduler_storage_root(scope, data) if "task_workspace_root" in data else None
    except ValueError as exc:
        await emit_command_error(session, "scheduler.list", exc)
        return True
    result = await _send_scheduler_snapshot(session, scheduler, scope=scope, storage_root=storage_root)
    await session.send_event(
        AgentEvent.command_result("scheduler.list", "", level="success", data=scope.apply({"tasks": result.tasks, "runs": result.runs}))
    )
    return True


async def handle_scheduler_add(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.scheduler_service import SchedulerServiceError, add_scheduled_task

    scheduler = _get_scheduler(session)
    try:
        scope = _scheduler_command_scope(session, data, scheduler=scheduler)
        result = await to_thread_cancel_safe(add_scheduled_task, scheduler, data, workspace_root=scope.workspace_root)
    except (SchedulerServiceError, ValueError) as exc:
        await emit_command_error(session, "scheduler.add", exc)
        return True
    await _send_scheduler_snapshot(session, scheduler, scope=scope, publish=data.get("scheduler_scope") != "global")
    await session.send_event(
        AgentEvent.command_result("scheduler.add", "", data=scope.apply({"name": result.task["name"], "task": result.task}))
    )
    return True


async def handle_scheduler_update(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.scheduler_service import SchedulerServiceError, update_scheduled_task

    scheduler = _get_scheduler(session)
    try:
        scope = _scheduler_command_scope(session, data, scheduler=scheduler, require_root=True)
        storage_root = _scheduler_storage_root(scope, data)
        result = await to_thread_cancel_safe(update_scheduled_task, scheduler, data, workspace_root=storage_root)
    except (SchedulerServiceError, ValueError) as exc:
        await emit_command_error(session, "scheduler.update", exc)
        return True
    await _send_scheduler_snapshot(session, scheduler, scope=scope, publish=data.get("scheduler_scope") != "global")
    await session.send_event(AgentEvent.command_result("scheduler.update", "", data=scope.apply({"task_id": result.task["id"], "task": result.task})))
    return True


async def handle_scheduler_history(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.scheduler_service import SchedulerServiceError, scheduled_run_history

    scheduler = _get_scheduler(session)
    try:
        scope = _scheduler_command_scope(session, data, scheduler=scheduler, require_root=True)
        storage_root = _scheduler_storage_root(scope, data)
        result = await to_thread_cancel_safe(scheduled_run_history, scheduler, data, workspace_root=storage_root)
    except (SchedulerServiceError, ValueError) as exc:
        await emit_command_error(session, "scheduler.history", exc)
        return True
    await session.send_event(AgentEvent.command_result("scheduler.history", "", data=scope.apply(result)))
    return True


async def handle_scheduler_unread_counts(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.scheduler_service import scheduled_unread_counts

    scheduler = _get_scheduler(session)
    try:
        scope = _scheduler_command_scope(session, data, scheduler=scheduler)
        root = None if data.get("scheduler_scope") == "global" else scope.workspace_root
        counts = await to_thread_cancel_safe(scheduled_unread_counts, scheduler, workspace_root=root)
    except (ValueError, OSError) as exc:
        await emit_command_error(session, "scheduler.unread_counts", exc)
        return True
    await session.send_event(AgentEvent.command_result("scheduler.unread_counts", "", level="success",
        data=scope.apply({"counts": counts})))
    return True


async def _update_scheduler_inbox(session: "WebSocketSession", data: dict[str, Any], *, single: bool) -> bool:
    from backend.services.scheduler_service import mark_scheduled_runs_read, set_scheduled_run_read_state

    scheduler = _get_scheduler(session)
    command = "scheduler.set_run_read_state" if single else "scheduler.mark_all_runs_read"
    update = set_scheduled_run_read_state if single else mark_scheduled_runs_read
    try:
        # Only an explicit global, untargeted action may span projects.
        global_all = not single and data.get("scheduler_scope") == "global" and "task_id" not in data
        if global_all and any(key in data for key in ("task_workspace_root", "workspace_root", "execution_workspace_root", "projectless_base")):
            raise ValueError("Task ID is required for a project-specific action")
        scope = _scheduler_command_scope(session, data, scheduler=scheduler, require_root=not global_all)
        changed = await to_thread_cancel_safe(update, scheduler, data, workspace_root=None if global_all else scope.workspace_root)
    except (ValueError, OSError) as exc:
        await emit_command_error(session, command, exc)
        return True
    await session.send_event(AgentEvent.command_result(command, "", level="success", data=scope.apply({"changed": changed})))
    return True


async def handle_scheduler_mark_all_runs_read(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _update_scheduler_inbox(session, data, single=False)


async def handle_scheduler_set_run_read_state(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _update_scheduler_inbox(session, data, single=True)


async def handle_mcp_update(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _run_mcp_server_command(
        session,
        data,
        command="mcp.update",
        invoke=lambda manager, payload: update_mcp_server(manager, payload),
        reload_other_managers=True,
        error_template="Failed to update MCP server: {exc}",
    )


async def handle_mcp_toggle(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    async def invoke(manager: Any, payload: dict[str, Any]) -> Any:
        enabled = payload.get("enabled")
        if not isinstance(enabled, bool):
            raise MCPServiceError("MCP enabled must be a boolean")
        return await toggle_mcp_server(
            manager,
            str(payload.get("name") or ""),
            enabled,
        )

    return await _run_mcp_server_command(
        session,
        data,
        command="mcp.toggle",
        invoke=invoke,
        reload_other_managers=True,
        error_template="Failed to toggle MCP server: {exc}",
    )


async def handle_scheduler_remove(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.scheduler_service import SchedulerServiceError, remove_scheduled_task

    scheduler = _get_scheduler(session)
    try:
        scope = _scheduler_command_scope(session, data, scheduler=scheduler, require_root=True)
        storage_root = _scheduler_storage_root(scope, data)
        await to_thread_cancel_safe(remove_scheduled_task, scheduler, data, workspace_root=storage_root)
        task_id = str(data.get("task_id") or data.get("id") or "").strip()
    except (SchedulerServiceError, ValueError) as exc:
        await emit_command_error(session, "scheduler.remove", exc)
        return True
    await _send_scheduler_snapshot(session, scheduler, scope=scope, publish=data.get("scheduler_scope") != "global")
    await session.send_event(
        AgentEvent.command_result(
            "scheduler.remove",
            "",
            data=scope.apply({"task_id": task_id}),
        )
    )
    return True


async def handle_scheduler_toggle(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.scheduler_service import SchedulerServiceError, toggle_scheduled_task

    scheduler = _get_scheduler(session)
    try:
        scope = _scheduler_command_scope(session, data, scheduler=scheduler, require_root=True)
        storage_root = _scheduler_storage_root(scope, data)
        result = await to_thread_cancel_safe(toggle_scheduled_task, scheduler, data, workspace_root=storage_root)
    except (SchedulerServiceError, ValueError) as exc:
        await emit_command_error(session, "scheduler.toggle", exc)
        return True
    await _send_scheduler_snapshot(session, scheduler, scope=scope, publish=data.get("scheduler_scope") != "global")
    await session.send_event(
        AgentEvent.command_result(
            "scheduler.toggle",
            "",
            data=scope.apply({"task_id": result.task["id"], "enabled": result.task["enabled"], "task": result.task}),
        )
    )
    return True


async def handle_mcp_oauth_login(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    try:
        manager = _command_mcp_manager(session, data)
        login = await login_mcp_server(manager, data.get("name", ""))
    except Exception as exc:
        await emit_command_error(session, "mcp.oauth.login", exc)
        return True
    await session.send_event(AgentEvent.command_result("mcp.oauth.login", "", data={
        "name": str(data.get("name", "")).strip(),
        "authorization_url": login.authorization_url,
        "login_id": login.login_id,
        "workspace_root": str(manager.workspace_root or ""),
    }))
    return True


def _session_thread_runtimes(session: "WebSocketSession", data: dict[str, Any]) -> list[Any]:
    runtimes: list[Any] = []
    seen_ids: set[int] = set()
    primary = _target_thread_runtime(session, _mcp_command_conversation_id(session, data))
    if primary is not None:
        runtimes.append(primary)
        seen_ids.add(id(primary))
    registry = getattr(session, "execution_contexts", None) or getattr(
        getattr(session, "ws_manager", None), "execution_contexts", None
    )
    thread_runtimes_fn = getattr(registry, "thread_runtimes", None) if registry is not None else None
    if callable(thread_runtimes_fn):
        for rt in thread_runtimes_fn():
            if rt is not None and id(rt) not in seen_ids:
                runtimes.append(rt)
                seen_ids.add(id(rt))
    return runtimes


async def handle_mcp_oauth_logout(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    name = str(data.get("name") or "").strip()
    runtime_errors: list[dict[str, str]] = []
    try:
        manager = _command_mcp_manager(session, data)
        servers = await logout_mcp_server(manager, data.get("name", ""))
    except Exception as exc:
        await emit_command_error(session, "mcp.oauth.logout", exc)
        return True

    # Evict live authenticated connections in active thread runtime pools so no
    # open thread continues reusing the revoked Bearer token.
    if name:
        for thread_runtime in _session_thread_runtimes(session, data):
            try:
                mcp_connections = getattr(thread_runtime, "mcp_connections", None)
                if mcp_connections is not None and callable(getattr(mcp_connections, "restart", None)):
                    await mcp_connections.restart(name)
            except Exception as exc:
                runtime_errors.append({"phase": "thread_runtime_logout", "message": str(exc)})

    # Propagate credential revocation to other workspace MCP managers (mirroring mcp.remove/update).
    try:
        await _reload_other_mcp_managers(manager)
    except MCPManagerReloadError as exc:
        runtime_errors.extend({"phase": "reload_other_workspaces", **failure} for failure in exc.failures)
    except Exception as exc:
        runtime_errors.append({"phase": "reload_other_workspaces", "message": str(exc)})

    refreshed = False
    if session.mcp_manager is manager:
        try:
            refreshed = session.refresh_tool_registry_if_mcp_changed(allow_when_busy=False)
        except Exception as exc:
            runtime_errors.append({"phase": "tool_projection", "message": str(exc)})

    await send_mcp_projection(session, manager,
        {"type": "mcp_status", "servers": servers},
    )
    result_data = _mcp_command_result_data(
        session,
        refreshed,
        name=name,
        status=_server_status_entry(servers, name),
    )
    level = "info"
    message = ""
    if runtime_errors:
        result_data["runtime_errors"] = runtime_errors
        level = "warning"
        message = "MCP OAuth credentials were cleared, but runtime cleanup was incomplete: " + "; ".join(
            err["message"] for err in runtime_errors
        )
    await session.send_event(
        AgentEvent.command_result(
            "mcp.oauth.logout",
            message,
            level=level,
            data=result_data,
        )
    )
    return True


def _provider_runtime(session: "WebSocketSession") -> Any:
    resolver = getattr(session, "_model_runtime_for_conversation", None)
    runtime = resolver(getattr(session, "active_conversation_id", None)) if callable(resolver) else None
    if runtime is None:
        raise ValueError(t_api("ws.provider_runtime_unavailable", locale=session_locale(session)))
    return runtime


async def handle_llm_provider_oauth_login(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    provider = str(data.get("provider") or data.get("provider_id") or "").strip()
    requested_conversation_id = str(data.get("conversation_id") or "").strip()
    conversation_id = str(session.active_conversation_id or "").strip()
    callbacks: _ProviderOAuthCallbacks | None = None
    try:
        if not provider:
            raise ValueError("provider is required")
        if not conversation_id:
            raise ValueError("provider login requires an active conversation")
        if requested_conversation_id and requested_conversation_id != conversation_id:
            raise ValueError("provider login conversation does not match the active conversation")
        runtime = _provider_runtime(session)
        callbacks = _ProviderOAuthCallbacks(session, conversation_id, provider)
        result = await runtime.login_provider(
            provider,
            callbacks,
        )
        session.refresh_llm_selection(prefer_config=False)
        await session.send_llm_state()
    except Exception as exc:
        await emit_command_error(session, "llm.provider.oauth.login", exc, data={"provider": provider})
        return True
    finally:
        if callbacks is not None:
            try:
                await callbacks.close()
            except Exception:
                logger.exception(
                    "Failed to close provider OAuth callbacks for %s/%s",
                    conversation_id,
                    provider,
                )
    await session.send_event(
        AgentEvent.command_result("llm.provider.oauth.login", "", data={"provider": provider, **result})
    )
    return True


async def handle_llm_provider_oauth_logout(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    provider = str(data.get("provider") or data.get("provider_id") or "").strip()
    requested_conversation_id = str(data.get("conversation_id") or "").strip()
    conversation_id = str(session.active_conversation_id or "").strip()
    try:
        if not provider:
            raise ValueError("provider is required")
        if not conversation_id:
            raise ValueError("provider logout requires an active conversation")
        if requested_conversation_id and requested_conversation_id != conversation_id:
            raise ValueError("provider logout conversation does not match the active conversation")
        runtime = _provider_runtime(session)
        removed = await runtime.logout_provider(provider)
        session.refresh_llm_selection(prefer_config=False)
        await session.send_llm_state()
    except Exception as exc:
        await emit_command_error(session, "llm.provider.oauth.logout", exc, data={"provider": provider})
        return True
    await session.send_event(
        AgentEvent.command_result("llm.provider.oauth.logout", "", data={"provider": provider, "removed": removed})
    )
    return True


async def handle_llm_provider_oauth_status(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    provider = str(data.get("provider") or data.get("provider_id") or "").strip()
    requested_conversation_id = str(data.get("conversation_id") or "").strip()
    conversation_id = str(session.active_conversation_id or "").strip()
    try:
        if not provider:
            raise ValueError("provider is required")
        if not conversation_id:
            raise ValueError("provider status requires an active conversation")
        if requested_conversation_id and requested_conversation_id != conversation_id:
            raise ValueError("provider status conversation does not match the active conversation")
        status = _provider_runtime(session).get_provider_auth_status(provider)
    except Exception as exc:
        await emit_command_error(session, "llm.provider.oauth.status", exc, data={"provider": provider})
        return True
    await session.send_event(
        AgentEvent.command_result("llm.provider.oauth.status", "", data={"provider": provider, **status})
    )
    return True


async def handle_scheduler_run_now(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.scheduler_service import SchedulerServiceError, run_scheduled_task_now

    scheduler = _get_scheduler(session)
    try:
        scope = _scheduler_command_scope(session, data, scheduler=scheduler, require_root=True)
        storage_root = _scheduler_storage_root(scope, data)
        await run_scheduled_task_now(scheduler, data, workspace_root=storage_root)
    except (SchedulerServiceError, ValueError) as exc:
        await emit_command_error(session, "scheduler.run_now", exc)
        return True
    await _send_scheduler_snapshot(session, scheduler, scope=scope, publish=data.get("scheduler_scope") != "global")
    await session.send_event(
        AgentEvent.command_result(
            "scheduler.run_now",
            "",
            data=scope.apply({"task_id": str(data.get("task_id", "")).strip()}),
        )
    )
    return True


async def handle_scheduler_retry(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.scheduler_service import SchedulerServiceError, retry_scheduled_task_run

    scheduler = _get_scheduler(session)
    try:
        scope = _scheduler_command_scope(session, data, scheduler=scheduler, require_root=True)
        storage_root = _scheduler_storage_root(scope, data)
        await retry_scheduled_task_run(scheduler, data, workspace_root=storage_root)
    except (SchedulerServiceError, ValueError) as exc:
        await emit_command_error(session, "scheduler.retry", exc)
        return True
    await _send_scheduler_snapshot(session, scheduler, scope=scope, publish=data.get("scheduler_scope") != "global")
    await session.send_event(
        AgentEvent.command_result(
            "scheduler.retry",
            "",
            data=scope.apply({"run_id": str(data.get("run_id", "")).strip()}),
        )
    )
    return True


async def handle_scheduler_cancel(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.services.scheduler_service import SchedulerServiceError, cancel_scheduled_task_run

    scheduler = _get_scheduler(session)
    try:
        scope = _scheduler_command_scope(session, data, scheduler=scheduler, require_root=True)
        storage_root = _scheduler_storage_root(scope, data)
        await to_thread_cancel_safe(cancel_scheduled_task_run, scheduler, data, workspace_root=storage_root)
    except (SchedulerServiceError, ValueError) as exc:
        await emit_command_error(session, "scheduler.cancel", exc)
        return True
    await _send_scheduler_snapshot(session, scheduler, scope=scope, publish=data.get("scheduler_scope") != "global")
    await session.send_event(
        AgentEvent.command_result(
            "scheduler.cancel",
            "",
            data=scope.apply({"run_id": str(data.get("run_id", "")).strip()}),
        )
    )
    return True


# ---------------------------------------------------------------------------
# Handler dispatch table
# ---------------------------------------------------------------------------

HANDLERS: dict[str, Any] = {
    "mcp.list": handle_mcp_list,
    "mcp.inventory.list": handle_mcp_inventory_list,
    "mcp.inventory.cancel": handle_mcp_inventory_cancel,
    "mcp.add": handle_mcp_add,
    "mcp.update": handle_mcp_update,
    "mcp.toggle": handle_mcp_toggle,
    "mcp.remove": handle_mcp_remove,
    "mcp.restart": handle_mcp_restart,
    "mcp.oauth.login": handle_mcp_oauth_login,
    "mcp.oauth.logout": handle_mcp_oauth_logout,
    "llm.provider.oauth.login": handle_llm_provider_oauth_login,
    "llm.provider.oauth.logout": handle_llm_provider_oauth_logout,
    "llm.provider.oauth.status": handle_llm_provider_oauth_status,
    "mcp.project.approve": handle_mcp_project_approve,
    "mcp.project.approve_all": handle_mcp_project_approve_all,
    "mcp.project.reject": handle_mcp_project_reject,
    "env.list": handle_env_list,
    "env.set": handle_env_set,
    "env.delete": handle_env_delete,
    "scheduler.list": handle_scheduler_list,
    "scheduler.add": handle_scheduler_add,
    "scheduler.update": handle_scheduler_update,
    "scheduler.history": handle_scheduler_history,
    "scheduler.unread_counts": handle_scheduler_unread_counts,
    "scheduler.mark_all_runs_read": handle_scheduler_mark_all_runs_read,
    "scheduler.set_run_read_state": handle_scheduler_set_run_read_state,
    "scheduler.remove": handle_scheduler_remove,
    "scheduler.toggle": handle_scheduler_toggle,
    "scheduler.run_now": handle_scheduler_run_now,
    "scheduler.retry": handle_scheduler_retry,
    "scheduler.cancel": handle_scheduler_cancel,
}
