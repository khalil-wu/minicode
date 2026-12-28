"""Codex 0.174.0-alpha.17 app-server/src/dynamic_tools.rs rejects the entire reply."""
import json

import pytest

from backend.tests.app_server.test_app_server_dynamic_result_formats import (
    _assert_dynamic_history,
    _run_dynamic_turn,
    execute_reply,
)


IMAGE = {"type": "inputImage", "imageUrl": "HtTpS://example.invalid/unwanted.png"}
AUDIO = {"type": "inputAudio", "audioUrl": "file:///unwanted.wav"}
IMAGE_ERROR = "remote image URLs are not supported; use an inline data URL instead"
AUDIO_ERROR = "audio URLs must use an inline data URL"


@pytest.mark.asyncio
@pytest.mark.parametrize("media,reason", [([IMAGE], IMAGE_ERROR), ([AUDIO], AUDIO_ERROR), ([AUDIO, IMAGE], IMAGE_ERROR)])
async def test_rejected_dynamic_media_becomes_one_failure_before_history_and_next_request(
    tmp_path, monkeypatch, media, reason,
):
    reply = {"success": True, "contentItems": [{"type": "inputText", "text": "REJECTED_PREFIX"}, *media]}
    receipt = await _run_dynamic_turn(tmp_path, monkeypatch, reply, reason)
    [result] = [event["data"] for event in receipt["sdkEvents"] if event["type"] == "tool_result"]
    assert result["is_error"] and result["dynamic_content_items"] == [{"type": "inputText", "text": reason}]
    [item] = [event["params"]["item"] for event in receipt["rpcNotifications"]
              if event["method"] == "item/completed" and event["params"]["item"]["type"] == "dynamicToolCall"]
    assert item["status"] == "failed" and item["success"] is False
    assert item["contentItems"] == result["dynamic_content_items"]
    _assert_dynamic_history(receipt, [item])
    assert "REJECTED_PREFIX" not in json.dumps(receipt["finalRaw"])
    _, followup = receipt["httpRequests"]
    [output] = [entry for entry in followup["body"]["input"] if entry.get("type") == "function_call_output"]
    assert (output["call_id"], output["output"]) == ("call-read", reason)


@pytest.mark.asyncio
async def test_dynamic_media_uses_case_insensitive_scheme_without_rewriting_payload():
    url = "DaTa:audio/wav;base64,AA=="
    audio, _, _ = await execute_reply({"success": True, "contentItems": [{"type": "inputAudio", "audioUrl": url}]})
    assert not audio.is_error and audio.native_tool_output == [{"type": "input_audio", "audio_url": url}]
    assert audio.audios == [{"media_type": "audio/wav", "data": "AA=="}]
    image, _, _ = await execute_reply({"success": False, "contentItems": [{"type": "inputImage", "imageUrl": "HTTP:bad"}]})
    assert image.is_error and image.native_tool_output == IMAGE_ERROR
    assert image.runtime_metadata["code_mode_result"].into_json() == IMAGE_ERROR
    assert "hook_output" not in image.runtime_metadata
