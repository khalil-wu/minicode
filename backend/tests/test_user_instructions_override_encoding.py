from pathlib import Path

import pytest
from fastapi import Response

from backend.agent import instruction_discovery
from backend.api import routes_llm
from backend.api.models import PersonalizationUpdateRequest


@pytest.mark.parametrize(
    ("raw", "effective"),
    [
        pytest.param(b"", None, id="empty"),
        pytest.param(" \n\t\u3000".encode(), None, id="whitespace"),
        pytest.param(b"\xef\xbb\xbf", "\ufeff", id="bom-only"),
        pytest.param(b"\xef\xbb\xbf \r\n", "\ufeff", id="bom-and-whitespace"),
        pytest.param(b"\xef\xbb\xbfRules\r\n", "\ufeffRules", id="bom-and-text"),
        pytest.param(b"\xff", "\ufffd", id="invalid-byte"),
        pytest.param(b"\xe2\x82", "\ufffd", id="truncated-utf8"),
        pytest.param(b" A\xffB\r\nC ", "A\ufffdB\r\nC", id="invalid-with-text"),
        pytest.param(" 指令 \n".encode(), "指令", id="unicode-text"),
    ],
)
def test_override_warning_matches_selected_home_instructions(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    raw: bytes,
    effective: str | None,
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
            (canonical, editable) if effective is None else (override, effective)
        ]
        assert payload["hasOverride"] is (bundle.blocks[0].path == override)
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
