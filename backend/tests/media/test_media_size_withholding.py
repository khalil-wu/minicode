import asyncio
import json

from backend.agent.context import ContextBuilder
from backend.agent.error_withholding import (
    ErrorWithholdingController,
    is_media_size_error,
)
from backend.agent.state import AgentState
from backend.agent.turn_recovery_runtime import (
    recover_withheld_error as _try_error_withholding_recovery,
)
from backend.config import TokenBudget
from backend.llm.base import LLMMessage, ToolCallEvent
from backend.llm.errors import (
    LLMErrorType,
    ProviderErrorType,
    classify_llm_error,
    sanitize_llm_error_message,
)


PNG_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
OTHER_PNG_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC"


def test_classification_uses_typed_wire_compatible_categories() -> None:
    classification = classify_llm_error("HTTP 429 rate limit exceeded")

    assert classification.error_type is LLMErrorType.API
    assert classification.provider_error_type is ProviderErrorType.RATE_LIMIT
    assert classification.error_type == "api"
    assert classification.provider_error_type == "rate_limit"
    assert json.dumps(
        {
            "error_type": classification.error_type,
            "provider_error_type": classification.provider_error_type,
        }
    ) == '{"error_type": "api", "provider_error_type": "rate_limit"}'


def test_classify_media_size_and_prompt_too_long() -> None:
    media = classify_llm_error(
        "Error code: 400 - image exceeds 5 MB maximum: 5316852 bytes > 5242880 bytes"
    )
    assert media.error_type == "media_size"
    assert media.retryable is True

    ptl = classify_llm_error("HTTP 413 prompt is too long for the model context window")
    assert ptl.error_type == "prompt_too_long"
    assert ptl.retryable is True


def test_classify_unsupported_image_input_as_fatal_provider_capability() -> None:
    classification = classify_llm_error(
        'HTTP 404: {"error":{"message":"No endpoints found that support image input"}}'
    )

    assert classification.error_type == "provider_capability"
    assert classification.provider_error_type == "unsupported_capability"
    assert classification.fatal is True
    assert classification.retryable is False


def test_classify_content_exists_risk_as_content_filter() -> None:
    raw = 'HTTP 400: {"error":{"message":"Content Exists Risk","type":"invalid_request_error"}}'

    classification = classify_llm_error(raw)
    message = sanitize_llm_error_message(raw, classification)

    assert classification.error_type == "blocked"
    assert classification.provider_error_type == "content_filter"
    assert classification.fatal is True
    assert classification.retryable is False
    assert "内容安全策略" in message
    assert "Content Exists Risk" not in message
    assert "invalid_request_error" not in message


def test_is_media_size_error_detects_common_phrases() -> None:
    assert is_media_size_error("image exceeds 5 MB maximum")
    assert is_media_size_error("image dimensions exceed for many-image requests")
    assert not is_media_size_error("rate limit exceeded")


def test_strip_historical_media_keeps_recent_user_attachments() -> None:
    builder = ContextBuilder(token_budget=TokenBudget(total=8_000))
    builder._history_store.append(
        LLMMessage(
            role="user",
            content="old question",
            images=[{"media_type": "image/png", "data": PNG_DATA}],
            documents=[{"media_type": "application/pdf", "data": "BBB", "file_name": "a.pdf"}],
        )
    )
    builder._history_store.append(LLMMessage(role="assistant", content="old answer"))
    builder._history_store.append(
        LLMMessage(
            role="user",
            content="new question",
            images=[{"media_type": "image/png", "data": OTHER_PNG_DATA}],
        )
    )

    stats = builder.strip_historical_media(keep_recent_user_turns=1)
    assert stats["messages"] == 1
    assert stats["images"] == 1
    assert stats["documents"] == 1
    rendered_users = [message for message in builder._render_prompt_messages(AgentState(user_message=""), None) if message.role == "user"]
    assert builder._history[0].images
    assert not rendered_users[0].images
    assert builder._history[0].documents
    assert not rendered_users[0].documents
    assert "media-size recovery" not in str(builder._history[0].content)
    assert "media-size recovery" in rendered_users[0].content
    assert builder._history[2].images and builder._history[2].images[0]["data"] == OTHER_PNG_DATA


def test_media_size_withholding_strips_before_compact() -> None:
    builder = ContextBuilder(token_budget=TokenBudget(total=8_000))
    builder._history_store.append(
        LLMMessage(
            role="user",
            content="old",
            images=[{"media_type": "image/png", "data": PNG_DATA}],
        )
    )
    builder._history_store.append(
        LLMMessage(
            role="user",
            content="latest",
            images=[{"media_type": "image/png", "data": OTHER_PNG_DATA}],
        )
    )
    state = AgentState(user_message="latest")
    controller = ErrorWithholdingController()
    classification = classify_llm_error(
        "image exceeds 5 MB maximum: 9000000 bytes > 5242880 bytes"
    )

    compact_calls = {"n": 0}

    async def _no_compact(s, c):
        compact_calls["n"] += 1
        return False

    recovered = asyncio.run(
        _try_error_withholding_recovery(
            error_controller=controller,
            classification=classification,
            error_content="image exceeds 5 MB maximum",
            state=state,
            ctx=builder,
            compact=_no_compact,
        )
    )
    assert recovered is True
    assert builder._history[0].images
    assert not builder._render_prompt_messages(AgentState(user_message=""), None)[1].images
    assert builder._history[1].images and builder._history[1].images[0]["data"] == OTHER_PNG_DATA
    assert compact_calls["n"] == 0


def test_content_filter_quarantines_only_latest_web_batch_and_recovers() -> None:
    builder = ContextBuilder(token_budget=TokenBudget(total=8_000))
    builder._history_store.append(LLMMessage(role="user", content="今天有什么新闻？"))
    builder._history_store.append(
        LLMMessage(
            role="assistant",
            tool_calls=[
                ToolCallEvent(id="search-1", name="web_search", arguments={"query": "今日新闻"}),
                ToolCallEvent(id="read-1", name="read_file", arguments={"file_path": "README.md"}),
            ],
        )
    )
    builder._history_store.append(
        LLMMessage(role="tool", name="web_search", tool_call_id="search-1", content="rejected source snippets")
    )
    builder._history_store.append(
        LLMMessage(role="tool", name="read_file", tool_call_id="read-1", content="workspace content")
    )
    state = AgentState(user_message="今天有什么新闻？")
    classification = classify_llm_error("HTTP 400 Content Exists Risk")
    compact_calls = {"n": 0}

    async def _no_compact(s, c):
        compact_calls["n"] += 1
        return False

    recovered = asyncio.run(
        _try_error_withholding_recovery(
            error_controller=ErrorWithholdingController(),
            classification=classification,
            error_content="模型服务商因内容安全策略拒绝了本次请求。（provider=content_filter, HTTP 400）",
            state=state,
            ctx=builder,
            compact=_no_compact,
        )
    )

    assert recovered is True
    assert "withheld after provider content-safety rejection" in builder._history[2].content
    assert "rejected source snippets" not in builder._history[2].content
    assert builder._history[3].content == "workspace content"
    assert compact_calls["n"] == 0
    assert builder.quarantine_latest_external_web_results() == 0


def test_content_filter_without_recent_web_results_is_not_retried() -> None:
    builder = ContextBuilder(token_budget=TokenBudget(total=8_000))
    builder._history_store.append(LLMMessage(role="user", content="ordinary request"))
    state = AgentState(user_message="ordinary request")
    classification = classify_llm_error("HTTP 400 Content Exists Risk")

    async def _no_compact(s, c):
        raise AssertionError("content filters must not trigger compaction")

    recovered = asyncio.run(
        _try_error_withholding_recovery(
            error_controller=ErrorWithholdingController(),
            classification=classification,
            error_content="provider_error_type=content_filter status=400",
            state=state,
            ctx=builder,
            compact=_no_compact,
        )
    )

    assert recovered is False


def test_reactive_compaction_runs_only_once_per_turn() -> None:
    builder = ContextBuilder(token_budget=TokenBudget(total=8_000))
    state = AgentState(user_message="latest")
    classification = classify_llm_error("prompt too long")
    compact_calls = {"n": 0}

    async def _compact_once(s, c):
        compact_calls["n"] += 1
        return True

    first = asyncio.run(_try_error_withholding_recovery(
        error_controller=ErrorWithholdingController(),
        classification=classification,
        error_content="prompt too long",
        state=state,
        ctx=builder,
        compact=_compact_once,
    ))
    second = asyncio.run(_try_error_withholding_recovery(
        error_controller=ErrorWithholdingController(),
        classification=classification,
        error_content="prompt too long",
        state=state,
        ctx=builder,
        compact=_compact_once,
    ))

    assert first is True
    assert second is False
    assert compact_calls["n"] == 1


def test_strip_historical_media_preserves_only_user_input() -> None:
    builder = ContextBuilder(token_budget=TokenBudget(total=8_000))
    builder._history_store.append(
        LLMMessage(
            role="user",
            content="only turn",
            images=[{"media_type": "image/png", "data": PNG_DATA}],
        )
    )
    stats = builder.strip_historical_media(keep_recent_user_turns=1)
    assert stats["images"] == 0
    assert builder._history[0].images
    rendered_users = [message for message in builder._render_prompt_messages(AgentState(user_message=""), None) if message.role == "user"]
    assert rendered_users[0].images


def test_content_filter_quarantines_web_fetch_read_artifact_and_recovers(tmp_path) -> None:
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from backend.artifact.store import ArtifactStore
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.tools.agent_artifact_tools import ReadArtifactTool
    from backend.tools.base import ToolResult
    from backend.tools.web_tools import WebFetchTool
    from tests.tools.test_web_tools import _FakeStreamClient, _FakeStreamResponse

    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    web_tool = WebFetchTool(store)
    unique_web_token = "UNIQUE_EXAMPLE_WEB_BODY_FILTERED"
    html = f"<html><head><title>Example Domain</title></head><body><p>{unique_web_token}</p></body></html>"
    web_tool._unrestricted_client = _FakeStreamClient(
        _FakeStreamResponse(html.encode("utf-8"), headers={"content-type": "text/html; charset=utf-8"})
    )
    llm = SimpleNamespace(side_query=AsyncMock(return_value="Brief summary"), configured_small_fast_model_id=lambda: "")
    fetch_ctx = ToolExecutionContext(
        permission=PermissionContext(mode="bypass"),
        conversation_id="conv-web-filter",
        workspace_root=tmp_path,
        llm=llm,
    )
    owner_token = store.bind_owner("conv-web-filter", str(tmp_path))
    try:
        fetch_result = asyncio.run(web_tool.execute({"url": "https://example.com/", "prompt": "Summarize"}, fetch_ctx))
    finally:
        store.reset_owner(owner_token)
    assert fetch_result.artifact_id
    web_art_id = fetch_result.artifact_id
    local_art_id = store.save(
        content="LOCAL_README_SAFE_CONTENT",
        source="read_file(README.md)",
        type="tool_result",
        conversation_id="conv-web-filter",
        workspace_root=tmp_path,
    )

    read_tool = ReadArtifactTool(store)
    read_ctx = ToolExecutionContext(
        permission=PermissionContext(),
        conversation_id="conv-web-filter",
        workspace_root=tmp_path,
    )
    web_read_res = asyncio.run(read_tool.execute({"artifact_id": web_art_id}, read_ctx))
    local_read_res = asyncio.run(read_tool.execute({"artifact_id": local_art_id}, read_ctx))

    assert web_read_res.result_kind == "web"
    assert web_read_res.evidence_type == "fetched"
    assert web_read_res.source_url == "https://example.com/"
    assert unique_web_token in web_read_res.to_context_string()
    assert local_read_res.result_kind is None
    assert local_read_res.evidence_type is None
    assert local_read_res.source_url is None

    builder = ContextBuilder(token_budget=TokenBudget(total=8_000), conversation_id="conv-web-filter", workspace_root=tmp_path)
    state = AgentState(user_message="Summarize example.com and README.md")
    builder._history_store.append(LLMMessage(role="user", content=state.user_message))
    builder._history_store.append(
        LLMMessage(
            role="assistant",
            tool_calls=[
                ToolCallEvent(id="call-web-read", name="read_artifact", arguments={"artifact_id": web_art_id}),
                ToolCallEvent(id="call-local-read", name="read_artifact", arguments={"artifact_id": local_art_id}),
                ToolCallEvent(id="call-file", name="read_file", arguments={"file_path": "README.md"}),
            ],
        )
    )
    builder.append_tool_result("call-web-read", "read_artifact", web_read_res, conversation_id="conv-web-filter", workspace_root=tmp_path)
    builder.append_tool_result("call-local-read", "read_artifact", local_read_res, conversation_id="conv-web-filter", workspace_root=tmp_path)
    builder.append_tool_result("call-file", "read_file", ToolResult(content="WORKSPACE_FILE_SAFE"), conversation_id="conv-web-filter", workspace_root=tmp_path)

    classification = classify_llm_error("HTTP 400 Content Exists Risk")
    async def _no_compact(s, c):
        raise AssertionError("content filters must not trigger compaction")

    recovered = asyncio.run(
        _try_error_withholding_recovery(
            error_controller=ErrorWithholdingController(),
            classification=classification,
            error_content="provider_error_type=content_filter status=400",
            state=state,
            ctx=builder,
            compact=_no_compact,
        )
    )
    assert recovered is True
    rendered = builder._render_prompt_messages(state, None)
    rendered_text = "\n".join(str(m.content or "") for m in rendered)
    assert unique_web_token not in rendered_text
    assert "LOCAL_README_SAFE_CONTENT" in rendered_text
    assert "WORKSPACE_FILE_SAFE" in rendered_text
    quarantined_msg = next(m for m in builder._history if m.role == "tool" and m.tool_call_id == "call-web-read")
    assert "[External web result withheld after provider content-safety rejection.]" in quarantined_msg.content
    assert state.user_message in rendered_text

    # Original artifact on disk and metadata stay intact
    assert unique_web_token in (store.get(web_art_id, conversation_id="conv-web-filter", workspace_root=tmp_path) or "")
    meta_after = store.get_meta(web_art_id, conversation_id="conv-web-filter", workspace_root=tmp_path)
    assert meta_after is not None and meta_after.source == "web_fetch(https://example.com/)" and meta_after.type == "web_content"

    # Bounded retry: a repeated rejection with no fresh external web results does not retry infinitely
    assert builder.quarantine_latest_external_web_results() == 0
    recovered_again = asyncio.run(
        _try_error_withholding_recovery(
            error_controller=ErrorWithholdingController(),
            classification=classification,
            error_content="provider_error_type=content_filter status=400",
            state=state,
            ctx=builder,
            compact=_no_compact,
        )
    )
    assert recovered_again is False


def test_content_filter_does_not_quarantine_local_or_attachment_read_artifact(tmp_path) -> None:
    import base64

    from backend.artifact.store import ArtifactStore
    from backend.attachments.store import AttachmentStore
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.tools.agent_artifact_tools import ReadArtifactTool

    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    attachments = AttachmentStore(base_dir=tmp_path / "attachments")
    local_art_id = store.save(
        content="LOCAL_ONLY_ARTIFACT",
        source="read_file(notes.md)",
        type="tool_result",
        conversation_id="conv-local",
        workspace_root=tmp_path,
    )
    attachments.save(
        artifact_id="att-doc-1",
        content="UPLOADED_USER_DOCUMENT_TEXT",
        metadata={
            "conversation_id": "conv-local",
            "workspace_root": str(tmp_path),
            "attachment": {"file_name": "report.pdf", "media_type": "application/pdf"},
        },
        native_data=base64.b64encode(b"%PDF-1.4").decode("ascii"),
    )
    tool = ReadArtifactTool(store, attachment_store=attachments)
    ctx = ToolExecutionContext(permission=PermissionContext(), conversation_id="conv-local", workspace_root=tmp_path)
    local_res = asyncio.run(tool.execute({"artifact_id": local_art_id}, ctx))
    att_res = asyncio.run(tool.execute({"artifact_id": "att-doc-1"}, ctx))
    assert local_res.result_kind is None and local_res.evidence_type is None
    assert att_res.result_kind is None and att_res.evidence_type is None

    builder = ContextBuilder(token_budget=TokenBudget(total=8_000), conversation_id="conv-local", workspace_root=tmp_path)
    state = AgentState(user_message="inspect local files")
    builder._history_store.append(LLMMessage(role="user", content=state.user_message))
    builder._history_store.append(
        LLMMessage(
            role="assistant",
            tool_calls=[
                ToolCallEvent(id="call-local", name="read_artifact", arguments={"artifact_id": local_art_id}),
                ToolCallEvent(id="call-att", name="read_artifact", arguments={"artifact_id": "att-doc-1"}),
            ],
        )
    )
    builder.append_tool_result("call-local", "read_artifact", local_res, conversation_id="conv-local", workspace_root=tmp_path)
    builder.append_tool_result("call-att", "read_artifact", att_res, conversation_id="conv-local", workspace_root=tmp_path)

    assert builder.quarantine_latest_external_web_results() == 0
    recovered = asyncio.run(
        _try_error_withholding_recovery(
            error_controller=ErrorWithholdingController(),
            classification=classify_llm_error("HTTP 400 Content Exists Risk"),
            error_content="provider_error_type=content_filter status=400",
            state=state,
            ctx=builder,
            compact=lambda s, c: asyncio.sleep(0, result=False),
        )
    )
    assert recovered is False


def test_content_filter_quarantines_web_search_artifact_and_paged_web_read(tmp_path) -> None:
    from backend.artifact.store import ArtifactStore
    from backend.permissions.context import PermissionContext, ToolExecutionContext
    from backend.tools.agent_artifact_tools import ReadArtifactTool

    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    search_art_id = store.save(
        content="SEARCH_LINE_1\nSEARCH_SENSITIVE_LINE_2",
        source="web_search(call_99)",
        type="tool_result",
        conversation_id="conv-web-paged",
        workspace_root=tmp_path,
    )
    fetch_art_id = store.save(
        content="TITLE\nLINE_TWO\nSENSITIVE_LINE_THREE",
        source="web_fetch(https://docs.example.org/guide)",
        type="web_content",
        conversation_id="conv-web-paged",
        workspace_root=tmp_path,
    )
    tool = ReadArtifactTool(store)
    ctx = ToolExecutionContext(permission=PermissionContext(), conversation_id="conv-web-paged", workspace_root=tmp_path)
    foreign_ctx = ToolExecutionContext(permission=PermissionContext(), conversation_id="conv-other", workspace_root=tmp_path)

    foreign_res = asyncio.run(tool.execute({"artifact_id": fetch_art_id}, foreign_ctx))
    assert foreign_res.is_error is True

    search_res = asyncio.run(tool.execute({"artifact_id": search_art_id}, ctx))
    paged_fetch_res = asyncio.run(tool.execute({"artifact_id": fetch_art_id, "offset": 3, "limit": 1}, ctx))
    assert search_res.result_kind == "search" and search_res.evidence_type == "candidate" and search_res.source_url is None
    assert paged_fetch_res.result_kind == "web" and paged_fetch_res.evidence_type == "fetched"
    assert paged_fetch_res.source_url == "https://docs.example.org/guide"

    builder = ContextBuilder(token_budget=TokenBudget(total=8_000), conversation_id="conv-web-paged", workspace_root=tmp_path)
    state = AgentState(user_message="compare search and paged web fetch")
    builder._history_store.append(LLMMessage(role="user", content=state.user_message))
    builder._history_store.append(
        LLMMessage(
            role="assistant",
            tool_calls=[
                ToolCallEvent(id="call-s", name="read_artifact", arguments={"artifact_id": search_art_id}),
                ToolCallEvent(id="call-f", name="read_artifact", arguments={"artifact_id": fetch_art_id, "offset": 3, "limit": 1}),
            ],
        )
    )
    builder.append_tool_result("call-s", "read_artifact", search_res, conversation_id="conv-web-paged", workspace_root=tmp_path)
    builder.append_tool_result("call-f", "read_artifact", paged_fetch_res, conversation_id="conv-web-paged", workspace_root=tmp_path)

    recovered = asyncio.run(
        _try_error_withholding_recovery(
            error_controller=ErrorWithholdingController(),
            classification=classify_llm_error("HTTP 400 Content Exists Risk"),
            error_content="provider_error_type=content_filter status=400",
            state=state,
            ctx=builder,
            compact=lambda s, c: asyncio.sleep(0, result=False),
        )
    )
    assert recovered is True
    rendered_text = "\n".join(str(m.content or "") for m in builder._render_prompt_messages(state, None))
    assert "SEARCH_SENSITIVE_LINE_2" not in rendered_text
    assert "SENSITIVE_LINE_THREE" not in rendered_text
    assert builder.quarantine_latest_external_web_results() == 0

