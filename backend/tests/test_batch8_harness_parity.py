"""Batch 8 regression tests: dynamic plugin SETTINGS_FILE and codex-rs tool harness parity."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import pytest

import backend.config as backend_config
from backend.mcp.result_projection import _truncate_text
from backend.services import plugin_settings_service
from backend.tools.command_support import approx_token_count, truncate_output_to_token_budget
from backend.tools.command_tool import _native_exec_output_projections
from backend.tools.view_image import VIEW_IMAGE_INVALID_MESSAGE, ViewImageTool


def test_plugin_settings_service_resolves_settings_file_dynamically_and_preserves_monkeypatch(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """plugin_settings_service must never freeze SETTINGS_FILE at import time."""
    first = tmp_path / "first" / "settings.json"
    second = tmp_path / "second" / "settings.json"
    override = tmp_path / "override" / "settings.json"
    locked_paths: list[Path] = []

    @contextmanager
    def record_locks(paths):
        locked_paths.extend(Path(p) for p in paths)
        yield

    monkeypatch.setattr(plugin_settings_service, "file_mutation_locks", record_locks)
    monkeypatch.setattr(plugin_settings_service, "_load_settings_json", lambda: {})
    monkeypatch.setattr(plugin_settings_service, "_write_settings_json", lambda _data: None)

    monkeypatch.setattr(backend_config, "SETTINGS_FILE", first)
    assert plugin_settings_service.SETTINGS_FILE is None
    assert plugin_settings_service._settings_file() == first
    plugin_settings_service._update_settings_json(lambda data: data.setdefault("a", 1))

    # Changing backend.config.SETTINGS_FILE later must redirect locking immediately.
    monkeypatch.setattr(backend_config, "SETTINGS_FILE", second)
    assert plugin_settings_service._settings_file() == second
    plugin_settings_service._update_settings_json(lambda data: data.setdefault("b", 2))

    # Explicit monkeypatch of plugin_settings_service.SETTINGS_FILE stays supported.
    monkeypatch.setattr(plugin_settings_service, "SETTINGS_FILE", override)
    assert plugin_settings_service._settings_file() == override
    plugin_settings_service._update_settings_json(lambda data: data.setdefault("c", 3))

    assert locked_paths == [first, second, override]


def test_truncate_output_to_token_budget_matches_codex_rs_truncate() -> None:
    """Parity with codex-rs/utils/string/src/truncate.rs:28-39, 149-160.

    - No extra newlines around ``…{removed_tokens} tokens truncated…``.
    - ``removed_tokens`` uses ``approx_tokens_from_byte_count(len(bytes) - max_bytes)``.
    - Multi-byte UTF-8 boundaries are floor/ceil aligned identically to Rust.
    """
    # 1. ASCII: 100 bytes over budget 16 bytes (4 tokens) -> ceil((100-16)/4) == 21.
    ascii_text = "A" * 50 + "B" * 50
    truncated, original_tokens, did_truncate = truncate_output_to_token_budget(ascii_text, 4)
    assert did_truncate is True
    assert original_tokens == 25
    assert truncated == ("A" * 8) + "…21 tokens truncated…" + ("B" * 8)
    assert "\n" not in truncated
    assert truncated == _truncate_text(ascii_text, "tokens", 4)

    # 2. Multi-byte UTF-8 crossing split boundary (each CJK char is 3 bytes).
    utf8_text = "你" * 10 + "Z" + "好" * 10  # 61 bytes
    truncated_utf8, orig_utf8, did_trunc_utf8 = truncate_output_to_token_budget(utf8_text, 3)
    # budget_bytes = 12 -> left=6 ("你你"), right=6 ("好好"), removed = ceil((61-12)/4) = 13.
    assert did_trunc_utf8 is True
    assert orig_utf8 == approx_token_count(utf8_text)
    assert truncated_utf8 == "你你…13 tokens truncated…好好"
    assert truncated_utf8 == _truncate_text(utf8_text, "tokens", 3)

    # 3. Split cutting inside a 3-byte char yields valid UTF-8 and exact byte-diff count.
    mid_cut_text = "ab" + ("中" * 8) + "cd"  # 28 bytes
    # budget_bytes = 8 (2 tokens): left=4 ("ab" + partial 2B -> "ab"), right=4 (partial 2B + "cd" -> "cd")
    # removed_tokens = ceil((28 - 8) / 4) = 5 (NOT orig 7 - ceil(2/4) - ceil(2/4) = 5, compare with budget 1 token below)
    mid_out, _mid_orig, mid_trunc = truncate_output_to_token_budget(mid_cut_text, 1)
    # budget_bytes = 4: left=2 ("ab"), right=2 ("cd"), removed = ceil((28-4)/4) = 6
    assert mid_trunc is True
    assert mid_out == "ab…6 tokens truncated…cd"
    assert mid_out == _truncate_text(mid_cut_text, "tokens", 1)

    # 4. Fits within budget -> unchanged.
    short = "hello world"
    same, same_tokens, same_trunc = truncate_output_to_token_budget(short, 10)
    assert (same, same_tokens, same_trunc) == (short, approx_token_count(short), False)


def test_native_exec_output_projections_handles_explicit_none_original_token_count() -> None:
    """Parity with codex-rs/core/src/unified_exec/output.rs:59-61.

    When ``omitted_bytes > 0`` and ``payload['original_token_count']`` is explicitly
    ``None``, the warning header must fall back to ``approx_token_count(raw)``
    rather than formatting ``original token count: None``.
    """
    raw = "X" * 200
    payload = {
        "chunk_id": "abc123",
        "wall_time_seconds": 0.1,
        "exit_code": 0,
        "original_token_count": None,
        "output": raw,
    }
    _model_payload, _code_payload, hook_output = _native_exec_output_projections(
        payload,
        context=None,
        max_output_tokens=10,
        omitted_bytes=42,
    )
    assert "original token count: None" not in hook_output
    assert f"Warning: truncated output (original token count: {approx_token_count(raw)})" in hook_output
    assert "... 42 bytes omitted ..." in hook_output


def test_view_image_invalid_data_matches_codex_rs_error_message(tmp_path: Path) -> None:
    """Parity with codex-rs/core/src/tools/handlers/view_image.rs:58-59."""
    assert (
        VIEW_IMAGE_INVALID_MESSAGE
        == "unable to process image: invalid or unsupported image data"
    )
    bad_file = tmp_path / "not-an-image.txt"
    bad_file.write_bytes(b"arbitrary file contents")
    tool = ViewImageTool()

    with patch("backend.tools.view_image._resolve_path", return_value=bad_file):
        result = asyncio.run(tool.execute({"path": str(bad_file)}))

    assert result.is_error is True
    assert result.content == "unable to process image: invalid or unsupported image data"
    assert not (result.runtime_metadata or {}).get("code_mode_result")


def test_commands_plugins_default_roots_resolve_state_root_dynamically(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """default_plugin_roots() must resolve backend.config.STATE_ROOT dynamically."""
    import backend.commands.plugins as plugin_commands
    import backend.config as backend_config

    monkeypatch.delenv("MINICODE_PLUGINS_DIR", raising=False)
    monkeypatch.setattr(plugin_commands, "STATE_ROOT", None)

    dynamic_state = tmp_path / "dynamic-state"
    monkeypatch.setattr(backend_config, "STATE_ROOT", dynamic_state)
    roots = plugin_commands.default_plugin_roots()
    assert roots == [
        dynamic_state / "extensions" / "plugins" / "installed",
        dynamic_state / "extensions" / "plugins" / "store",
        dynamic_state / "extensions" / "plugins",
    ]

    override_state = tmp_path / "override-state"
    monkeypatch.setattr(plugin_commands, "STATE_ROOT", override_state)
    overridden = plugin_commands.default_plugin_roots()
    assert overridden == [
        override_state / "extensions" / "plugins" / "installed",
        override_state / "extensions" / "plugins" / "store",
        override_state / "extensions" / "plugins",
    ]
