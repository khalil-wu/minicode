from __future__ import annotations

from types import SimpleNamespace

from backend.ws.turn_wait_state import TurnWaitState


class ElicitationSession:
    def __init__(self, repository, response):
        self.session_id = "audit-form-session"
        self.is_connected = True
        self.conversation_repo = repository
        self.session_lifecycle = SimpleNamespace(workspace_root_for_conversation=lambda conversation: conversation.workspace_root)
        self.turn_wait_state = TurnWaitState()
        self.response = response
        self.prompts = []
        self.events = []
        self.terminal = []

    async def send_payload(self, payload, *, log_context):
        self.prompts.append(payload)
        self.turn_wait_state.pending_elicitations[payload["request_id"]].set_result(self.response)
        return True

    async def send_event(self, event):
        self.events.append(event.to_ws_message())

    async def emit_approval_cancelled_once(self, request_ids, *, reason, conversation_id, notification_claims=None):
        self.terminal.append((request_ids, reason, conversation_id))
