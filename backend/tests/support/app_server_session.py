from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any


class RecordingSession:
    def __init__(self, handler=None) -> None:
        self.sent_requests: list[tuple[str, dict[str, Any]]] = []
        self.notifications: list[tuple[str, dict[str, Any]]] = []
        self._handler = handler
        self._seq = 0
        self.closed = False

    def next_request_id(self) -> str:
        self._seq += 1
        return f"req_{self._seq}"

    async def send_request(self, method: str, params: dict[str, Any], request_id: str | None = None):
        self.sent_requests.append((method, dict(params)))
        if self._handler is not None:
            return await self._handler(method, params, request_id)
        return {"success": True, "contentItems": [{"type": "inputText", "text": "ok"}]}

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, dict(params)))

    async def send_notification(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, dict(params)))


def make_active_turn() -> Any:
    return SimpleNamespace(cancel_event=asyncio.Event())


async def noop_notify(_method: str, _params: dict[str, Any]) -> None:
    return None
