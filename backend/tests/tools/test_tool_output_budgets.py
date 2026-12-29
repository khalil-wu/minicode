from __future__ import annotations

import pytest

from backend.agent.code_execution_vm import CodeVM
from backend.tools.code_execution import (
    BOUNDED_OUTPUT_MAX_AUDIO_BYTES,
    BOUNDED_OUTPUT_MAX_BYTES,
    BOUNDED_OUTPUT_MAX_IMAGE_BYTES,
    BOUNDED_OUTPUT_MAX_ITEMS,
    CODE_MODE_OMISSION_PREFIX,
    _budget_code_mode_output,
)


@pytest.mark.asyncio
async def test_w11crt08_bounded_output_over_1mib_keeps_head_tail_without_rangeerror():
    vm = CodeVM()
    try:
        code = (
            'const head = "A".repeat(524288);'
            'const mid = "M".repeat(1048576);'
            'const tail = "Z".repeat(524288);'
            'text(head + mid + tail);'
            'text("after_large");'
        )
        packet = await vm.step("start", {"code": code, "tools": [], "storage": {}})
        assert packet["done"] is True
        assert packet["error"] == ""
        texts = [item["text"] for item in packet["output"] if item["kind"] == "text"]
        assert texts[0] == "A" * 524288
        assert texts[1].startswith(CODE_MODE_OMISSION_PREFIX)
        assert "omitted 1048587 text bytes" in texts[1] or "omitted 10485" in texts[1]
        assert texts[-1] == "after_large"
        retained_payload_bytes = sum(
            len(t.encode("utf-8")) for t in texts if not t.startswith(CODE_MODE_OMISSION_PREFIX)
        )
        assert retained_payload_bytes <= BOUNDED_OUTPUT_MAX_BYTES
    finally:
        vm.close()


@pytest.mark.asyncio
async def test_w11crt08_bounded_output_utf8_emoji_boundary_and_32k_item_limit():
    vm = CodeVM()
    try:
        half = BOUNDED_OUTPUT_MAX_BYTES // 2
        code = (
            f'const s = "a".repeat({half - 1}) + "😀".repeat(300000) + "END";'
            'text(s);'
        )
        packet = await vm.step("start", {"code": code, "tools": [], "storage": {}})
        assert packet["done"] is True and packet["error"] == ""
        texts = [item["text"] for item in packet["output"] if item["kind"] == "text"]
        assert texts[0] == "a" * (half - 1)
        assert any(t.startswith(CODE_MODE_OMISSION_PREFIX) for t in texts)
        assert texts[-1].endswith("END")
        for t in texts:
            t.encode("utf-8", errors="strict")
    finally:
        vm.close()

    vm2 = CodeVM()
    try:
        code2 = (
            f'for (let i = 0; i < {BOUNDED_OUTPUT_MAX_ITEMS}; i++) text("");'
            'text("last");'
        )
        packet2 = await vm2.step("start", {"code": code2, "tools": [], "storage": {}})
        assert packet2["done"] is True and packet2["error"] == ""
        out = packet2["output"]
        assert out[-1] == {"kind": "text", "text": "last"}
        notices = [item["text"] for item in out if item["kind"] == "text" and item["text"].startswith(CODE_MODE_OMISSION_PREFIX)]
        assert len(notices) == 1
        assert "discarded 2 text segments, 0 images, 0 audio items" in notices[0]
        assert len(out) == BOUNDED_OUTPUT_MAX_ITEMS
    finally:
        vm2.close()


@pytest.mark.asyncio
async def test_w11crt08_image_and_audio_independent_byte_budgets_and_reclaim():
    vm = CodeVM()
    try:
        code = (
            'const prefix = "data:image/png;base64,";'
            f'const big = prefix + "A".repeat({BOUNDED_OUTPUT_MAX_IMAGE_BYTES} - prefix.length - 10);'
            'image(big);'
            'generatedImage({ image_url: prefix + "B".repeat(100), output_hint: "hint_kept" });'
            'await yield_control();'
            'image(prefix + "C".repeat(100));'
        )
        packet = await vm.step("start", {"code": code, "tools": [], "storage": {}})
        assert packet["done"] is True and packet["error"] == ""
        out = packet["output"]
        yield_idx = next(i for i, item in enumerate(out) if item["kind"] == "yield")
        first_obs = out[:yield_idx]
        second_obs = out[yield_idx + 1 :]
        assert sum(1 for item in first_obs if item["kind"] == "image") == 1
        assert any(
            item["kind"] == "text"
            and item["text"].startswith(CODE_MODE_OMISSION_PREFIX)
            and "1 images" in item["text"]
            for item in first_obs
        )
        assert any(item["kind"] == "text" and item["text"] == "hint_kept" for item in first_obs)
        assert sum(1 for item in second_obs if item["kind"] == "image") == 1
    finally:
        vm.close()

    vm_reclaim = CodeVM()
    try:
        half = BOUNDED_OUTPUT_MAX_ITEMS // 2
        code_reclaim = (
            'const prefix = "data:image/png;base64,";'
            f'for (let i = 0; i < {half}; i++) text("");'
            f'image(prefix + "I".repeat({BOUNDED_OUTPUT_MAX_IMAGE_BYTES} - prefix.length));'
            f'for (let i = 0; i < {half - 1}; i++) text("");'
            'image(prefix + "R".repeat(32));'
        )
        pkt = await vm_reclaim.step("start", {"code": code_reclaim, "tools": [], "storage": {}})
        assert pkt["done"] is True and pkt["error"] == ""
        out = pkt["output"]
        assert out[-1]["kind"] == "image"
        assert out[-1]["image_url"].endswith("R" * 32)
        notices = [item["text"] for item in out if item["kind"] == "text" and item["text"].startswith(CODE_MODE_OMISSION_PREFIX)]
        assert len(notices) == 1 and "1 images" in notices[0]
    finally:
        vm_reclaim.close()

    vm_audio = CodeVM()
    try:
        chunk_bytes = 16 * 1024 * 1024
        assert 3 * chunk_bytes < BOUNDED_OUTPUT_MAX_AUDIO_BYTES < 4 * chunk_bytes
        code_audio = (
            'const prefix = "data:audio/wav;base64,";'
            f'const clip = prefix + "A".repeat({chunk_bytes} - prefix.length);'
            'audio(clip); audio(clip); audio(clip); audio(clip);'
        )
        pkt_a = await vm_audio.step("start", {"code": code_audio, "tools": [], "storage": {}})
        assert pkt_a["done"] is True and pkt_a["error"] == ""
        out_a = pkt_a["output"]
        assert sum(1 for item in out_a if item["kind"] == "audio") == 3
        assert any(
            item["kind"] == "text"
            and item["text"].startswith(CODE_MODE_OMISSION_PREFIX)
            and "1 audio items" in item["text"]
            for item in out_a
        )
    finally:
        vm_audio.close()

    vm_scatter = CodeVM()
    try:
        code_scatter = (
            'const prefix = "data:image/png;base64,";'
            f'const full = prefix + "F".repeat({BOUNDED_OUTPUT_MAX_IMAGE_BYTES} - prefix.length);'
            'const drop = prefix + "D".repeat(16);'
            'image(full);'
            'for (let i = 0; i < 6; i++) { text("sep" + i); image(drop); }'
        )
        pkt_s = await vm_scatter.step("start", {"code": code_scatter, "tools": [], "storage": {}})
        assert pkt_s["done"] is True and pkt_s["error"] == ""
        notices = [item["text"] for item in pkt_s["output"] if item["kind"] == "text" and item["text"].startswith(CODE_MODE_OMISSION_PREFIX)]
        assert len(notices) == 1
        assert "across this observation, " in notices[0]
        assert "6 images" in notices[0]
    finally:
        vm_scatter.close()


def test_w11crt08_outer_token_budget_preserves_collector_omission_notice():
    notice = (
        "[Code Mode session output limit reached: omitted 500000 text bytes; "
        "discarded 10 text segments, 1 images, 0 audio items]"
    )
    items = [
        {"type": "input_text", "text": "HEAD " + ("x" * 2000)},
        {"type": "input_text", "text": notice},
        {"type": "input_text", "text": ("y" * 2000) + " TAIL"},
    ]
    rendered = _budget_code_mode_output(
        items,
        status="Script completed",
        wall_time=0.2,
        max_tokens=32,
        original_supported=True,
    )
    assert any(item.get("text") == notice for item in rendered)
