from __future__ import annotations

import httpx
import pytest

from backend.secret_redaction import redact_secrets
from backend.services import llm_provider_helpers


@pytest.mark.parametrize(
    "secret",
    [
        "sk_tr_SYNTHETIC_TOKEN_RHYTHM_KEY_123456789",
        "sk-proj-SYNTHETIC_OPENAI_PROJECT_KEY_123456789",
        "sk-SYNTHETIC_STANDARD_KEY_123456789",
    ],
)
def test_secret_redaction_covers_current_gateway_key_shapes(secret: str) -> None:
    redacted = redact_secrets(f"before {secret} after")

    assert secret not in redacted
    assert "REDACTED" in redacted


def test_provider_error_messages_use_codex_secret_redaction() -> None:
    response = httpx.Response(
        401,
        text='{"error":"invalid_api_key", "token":"abcdefghijklmno123"}',
        request=httpx.Request("GET", "https://provider.example/v1/models"),
    )
    error = httpx.HTTPStatusError("provider rejected request", request=response.request, response=response)

    message = llm_provider_helpers._http_error_message(error)

    assert "abcdefghijklmno123" not in message
    assert '"token":"[REDACTED_SECRET]"' in message
    assert redact_secrets("Authorization: Bearer abcdefghijklmnop") == (
        "Authorization: Bearer [REDACTED_SECRET]"
    )
