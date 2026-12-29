from __future__ import annotations

from types import SimpleNamespace

from backend.agent.policies.stream_retry import DefaultStreamRetryPolicy, StreamRetryState
from backend.config import AgentSettings
from backend.llm.errors import classify_llm_error, retry_after_seconds


def test_stream_idle_timeout_and_retry_defaults_match_codex() -> None:
    settings = AgentSettings()
    # Codex model-provider-info and async-utils/backoff defaults.
    assert settings.stream_timeout_seconds == 300.0
    assert settings.stream_max_attempts == 5
    assert settings.stream_retry_delay_seconds == 0.2
    assert AgentSettings().max_turn_seconds == 0.0


def test_stream_retry_uses_codex_jittered_backoff() -> None:
    policy = DefaultStreamRetryPolicy(AgentSettings())

    assert 0.18 <= policy.decide_retry("503 service unavailable", 0).delay_seconds <= 0.22
    assert 0.36 <= policy.decide_retry("503 service unavailable", 1).delay_seconds <= 0.44
    assert 0.72 <= policy.decide_retry("503 service unavailable", 2).delay_seconds <= 0.88
    assert policy.decide_retry("503 service unavailable", 4).should_retry is True
    assert policy.decide_retry("503 service unavailable", 5).should_retry is False


def test_stream_retry_classifies_pi_and_claude_transient_provider_shapes() -> None:
    for message, provider_error_type in (
        ("overloaded_error", "busy"),
        ("HTTP 529", "busy"),
        ("HTTP 524", "network"),
        ("ResourceExhausted", "busy"),
    ):
        classification = classify_llm_error(message)
        assert classification.retryable is True
        assert classification.provider_error_type == provider_error_type


def test_cloudflare_525_is_transient_even_when_body_looks_blocked() -> None:
    error = RuntimeError(
        "Cloudflare SSL handshake failed; your request was blocked (cf-ray=abc)"
    )
    error.status_code = 525  # type: ignore[attr-defined]

    classification = classify_llm_error(error)

    assert classification.fatal is False
    assert classification.retryable is True
    assert classification.error_type == "api"
    assert classification.provider_error_type == "network"


def test_stream_retry_retries_525_but_not_real_policy_block() -> None:
    policy = DefaultStreamRetryPolicy(AgentSettings())

    retry = policy.decide_retry(
        "provider_error_type=blocked status=525 Cloudflare SSL handshake failed",
        0,
    )
    blocked = policy.decide_retry(
        "provider_error_type=blocked status=403 request was blocked by policy",
        0,
    )

    assert retry.should_retry is True
    assert 0.18 <= retry.delay_seconds <= 0.22
    assert blocked.should_retry is False


def test_stream_retry_does_not_add_a_foreground_or_three_error_capacity_fuse() -> None:
    policy = DefaultStreamRetryPolicy(AgentSettings())
    state = StreamRetryState()

    assert policy.decide_retry(
        "HTTP 529 overloaded", 0, query_source="background", retry_state=state
    ).should_retry is True

    state = StreamRetryState()
    assert policy.decide_retry(
        "HTTP 529 overloaded", 0, query_source="user", retry_state=state
    ).should_retry is True
    assert policy.decide_retry(
        "HTTP 529 overloaded", 1, query_source="user", retry_state=state
    ).should_retry is True
    assert policy.decide_retry(
        "HTTP 529 overloaded", 2, query_source="user", retry_state=state
    ).should_retry is True

    # The request owner requires server advice for overloads; the local policy
    # only decides the configured retry budget, independent of task source.
    assert policy.decide_retry(
        "HTTP 503 unavailable", 3, query_source="user", retry_state=state
    ).should_retry is True
    assert policy.decide_retry(
        "HTTP 529 overloaded", 4, query_source="user", retry_state=state
    ).should_retry is True


def test_stream_retry_keeps_legacy_two_argument_policy_compatible() -> None:
    class LegacyPolicy:
        def decide_retry(self, error_message: str, attempt_index: int):
            assert error_message == "503 service unavailable"
            assert attempt_index == 0
            return SimpleNamespace(
                should_retry=True,
                delay_seconds=0.0,
                max_attempts=1,
            )

    from backend.agent.loop_runtime_helpers import plan_stream_retry

    assert plan_stream_retry(
        LegacyPolicy(),
        "503 service unavailable",
        0,
        query_source="background",
        retry_state=StreamRetryState(),
    ) == (1, 0.0)


def test_retry_after_parser_accepts_response_header_and_projected_error() -> None:
    response_error = RuntimeError("HTTP 429")
    response_error.response = SimpleNamespace(  # type: ignore[attr-defined]
        headers={"Retry-After": "11"}
    )
    assert retry_after_seconds(response_error) == 11.0

    projected_error = RuntimeError("rate limited")
    projected_error.retry_after_seconds = 7.5  # type: ignore[attr-defined]
    assert retry_after_seconds(projected_error) == 7.5
