from pathlib import Path

import pytest
from fastapi import Response

from backend.agent import instruction_discovery
from backend.api import routes_llm
from backend.api.models import PersonalizationUpdateRequest


@pytest.mark.parametrize(
    ("raw", "desktop_warning", "cli_override"),
    [
        pytest.param(b"", False, None, id="empty"),
        pytest.param(" \n\t\u3000".encode(), False, None, id="whitespace"),
        pytest.param(b"\xef\xbb\xbf", False, "\ufeff", id="bom-only"),
        pytest.param(b"\xef\xbb\xbf \r\n", False, "\ufeff", id="bom-and-whitespace"),
        pytest.param(b"\xef\xbb\xbfRules\r\n", True, "\ufeffRules", id="bom-and-text"),
        pytest.param(" \ufeff \n".encode(), False, "\ufeff", id="embedded-bom"),
        pytest.param("\ufeff\ufeff".encode(), False, "\ufeff\ufeff", id="double-bom"),
        pytest.param("\u0085".encode(), True, None, id="next-line"),
        pytest.param("\u0085text\u0085".encode(), True, "text", id="next-line-edges"),
        pytest.param(b"\x1c", True, "\x1c", id="file-separator"),
        pytest.param(b"\x1d", True, "\x1d", id="group-separator"),
        pytest.param(b"\x1e", True, "\x1e", id="record-separator"),
        pytest.param(b"\x1f", True, "\x1f", id="unit-separator"),
        pytest.param(b" \x1cText\x1f\n", True, "\x1cText\x1f", id="separator-edges"),
        pytest.param("\u200b".encode(), True, "\u200b", id="zero-width-space"),
        pytest.param(
            "\u00a0\u2007\u2028\u2029\u202f".encode(), False, None, id="unicode-spaces"
        ),
        pytest.param("\ufeff\u0085".encode(), True, "\ufeff", id="bom-next-line"),
        pytest.param(b"\xff", True, "\ufffd", id="invalid-byte"),
        pytest.param(b"\xe2\x82", True, "\ufffd", id="truncated-utf8"),
        pytest.param(b"\xef\xbb", True, "\ufffd", id="truncated-bom"),
        pytest.param(b"\xef\xbb\xbf\xff", True, "\ufeff\ufffd", id="invalid-after-bom"),
        pytest.param(b" A\xffB\r\nC ", True, "A\ufffdB\r\nC", id="invalid-with-text"),
        pytest.param(" 指令 \n".encode(), True, "指令", id="unicode-text"),
    ],
)
def test_desktop_override_warning_and_cli_home_instructions(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    raw: bytes,
    desktop_warning: bool,
    cli_override: str | None,
) -> None:
    canonical = tmp_path / "AGENTS.md"
    override = tmp_path / "AGENTS.override.md"
    canonical.write_bytes(b"Original")
    override.write_bytes(raw)
    monkeypatch.setattr(routes_llm, "USER_INSTRUCTIONS_FILE", canonical)
    monkeypatch.setattr(
        instruction_discovery, "get_minicode_config_home_dir", lambda: tmp_path
    )

    def check(payload: dict[str, object], editable: str) -> None:
        bundle = instruction_discovery.load_project_guideline_bundle(None)
        assert bundle.warnings == ()
        assert [(block.path, block.content) for block in bundle.blocks] == [
            (canonical, editable) if cli_override is None else (override, cli_override)
        ]
        assert bundle.rendered_markdown == (
            editable if cli_override is None else cli_override
        )
        assert payload["hasOverride"] is desktop_warning
        assert payload["has_override"] is payload["hasOverride"]
        assert payload["instructions"] == editable
        assert canonical.read_bytes() == editable.encode()
        assert override.read_bytes() == raw

    check(routes_llm.get_personalization_settings_api(Response()), "Original")
    saved = routes_llm.update_personalization_settings_api(
        PersonalizationUpdateRequest(instructions="Updated"),
        Response(),
    )
    check(saved, "Updated")
    override.unlink()
    assert (
        routes_llm.get_personalization_settings_api(Response())["hasOverride"] is False
    )
    assert (
        instruction_discovery.load_project_guideline_bundle(None).rendered_markdown
        == "Updated"
    )


def test_unreadable_override_does_not_hide_discovery_warning(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    canonical = tmp_path / "AGENTS.md"
    override = tmp_path / "AGENTS.override.md"
    canonical.write_bytes(b"Fallback")
    override.write_bytes(b"Unreachable")
    monkeypatch.setattr(routes_llm, "USER_INSTRUCTIONS_FILE", canonical)
    monkeypatch.setattr(
        instruction_discovery, "get_minicode_config_home_dir", lambda: tmp_path
    )
    read_bytes = Path.read_bytes

    def read(path: Path) -> bytes:
        if path == override:
            raise PermissionError("override unavailable")
        return read_bytes(path)

    monkeypatch.setattr(Path, "read_bytes", read)
    assert (
        routes_llm.get_personalization_settings_api(Response())["hasOverride"] is False
    )
    bundle = instruction_discovery.load_project_guideline_bundle(None)
    assert bundle.rendered_markdown == "Fallback"
    assert len(bundle.warnings) == 1
    assert str(override) in bundle.warnings[0]
