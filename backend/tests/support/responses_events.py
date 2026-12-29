from __future__ import annotations

from typing import Any


def completed_response_event(response_id: str, text: str, input_tokens: int) -> dict[str, Any]:
    return {
        "type": "response.completed",
        "response": {
            "id": response_id,
            "status": "completed",
            "output": [
                {
                    "type": "message",
                    "role": "assistant",
                    "id": f"msg-{response_id}",
                    "status": "completed",
                    "content": [{"type": "output_text", "text": text, "annotations": []}],
                }
            ],
            "usage": {"input_tokens": input_tokens, "output_tokens": 5},
        },
    }
