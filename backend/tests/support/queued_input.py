from __future__ import annotations

from backend.agent.message import UserCommand


def queued_command(index=0):
    return UserCommand(type='user_message', data={'client_command_id': f'cancelled-input-{index}',
        'conversation_id': 'owned-conversation', 'content': f'未准入的原始输入 {index}\nwith attachment'})
