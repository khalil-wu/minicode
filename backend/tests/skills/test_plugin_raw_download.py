"""Tests for raw single-file plugin download endpoint and service."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from backend.api import routes_skills
from backend.services import plugin_editor_service as editor
from backend.services.plugin_settings_service import PluginSettingsError
from backend.workspace import trust as workspace_trust


def _setup_plugin(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, trusted: bool = True) -> tuple[Path, Path]:
    plugin_dir = tmp_path / "demo-plugin"
    plugin_dir.mkdir()
    (plugin_dir / ".minicode-plugin").mkdir()
    (plugin_dir / ".minicode-plugin" / "plugin.json").write_text(
        json.dumps({"name": "demo-plugin", "version": "1.0.0"}),
        encoding="utf-8",
    )
    outside = tmp_path / "secret.bin"
    outside.write_bytes(b"TOP-SECRET")

    monkeypatch.setattr(
        editor,
        "PluginManager",
        lambda *_a, **_kw: SimpleNamespace(
            resolve=lambda plugin_id, require_enabled=False: (
                {"id": "demo-plugin", "name": "demo-plugin", "path": str(plugin_dir)}
                if plugin_id == "demo-plugin"
                else None
            ),
            snapshot=lambda: SimpleNamespace(plugins=[]),
        ),
    )
    monkeypatch.setattr(routes_skills, "_plugin_scope", lambda _ws: (None, None))
    monkeypatch.setattr(workspace_trust, "is_workspace_trusted", lambda _p: trusted)
    return plugin_dir, outside


def _make_client() -> TestClient:
    app = FastAPI()
    app.include_router(routes_skills.router)
    return TestClient(app)


def test_raw_download_binary_round_trip_and_headers(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    plugin_dir, _ = _setup_plugin(tmp_path, monkeypatch, trusted=False)
    assets = plugin_dir / "assets"
    assets.mkdir()
    png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\xff\xfe\xfd\x80"
    (assets / "icon.png").write_bytes(png_bytes)
    unknown_bytes = bytes(range(256))
    (assets / "blob.customext").write_bytes(unknown_bytes)

    with _make_client() as client:
        res = client.get("/api/plugins/demo-plugin/files/raw", params={"path": "assets/icon.png"})
        assert res.status_code == 200
        assert res.content == png_bytes
        assert res.headers["content-type"].startswith("image/png")
        assert res.headers["content-disposition"] == 'attachment; filename="icon.png"'
        assert res.headers["x-content-type-options"] == "nosniff"
        assert res.headers["cache-control"] == "no-store"

        res_unknown = client.get("/api/plugins/demo-plugin/files/raw", params={"path": "assets/blob.customext"})
        assert res_unknown.status_code == 200
        assert res_unknown.content == unknown_bytes
        assert res_unknown.headers["content-type"].startswith("application/octet-stream")
        assert res_unknown.headers["content-disposition"] == 'attachment; filename="blob.customext"'


def test_raw_download_allows_file_above_text_editor_limit(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    plugin_dir, _ = _setup_plugin(tmp_path, monkeypatch)
    payload = b"A" * (editor.MAX_PLUGIN_FILE_BYTES + 128)
    (plugin_dir / "large.txt").write_bytes(payload)

    with pytest.raises(PluginSettingsError) as exc_info:
        editor.read_plugin_file("demo-plugin", "large.txt", config_stack=None)
    assert exc_info.value.status_code == 413

    with _make_client() as client:
        res = client.get("/api/plugins/demo-plugin/files/raw", params={"path": "large.txt"})
        assert res.status_code == 200
        assert res.content == payload


def test_raw_download_rejects_oversized_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    plugin_dir, _ = _setup_plugin(tmp_path, monkeypatch)
    monkeypatch.setattr(editor, "MAX_PLUGIN_RAW_DOWNLOAD_BYTES", 64)
    (plugin_dir / "too-big.bin").write_bytes(b"\x01" * 65)

    with _make_client() as client:
        res = client.get("/api/plugins/demo-plugin/files/raw", params={"path": "too-big.bin"})
        assert res.status_code == 413


def test_raw_download_missing_and_directory_return_404(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    plugin_dir, _ = _setup_plugin(tmp_path, monkeypatch)
    (plugin_dir / "subdir").mkdir()

    with _make_client() as client:
        assert client.get("/api/plugins/demo-plugin/files/raw", params={"path": "does-not-exist.bin"}).status_code == 404
        assert client.get("/api/plugins/demo-plugin/files/raw", params={"path": "subdir"}).status_code == 404
        assert client.get("/api/plugins/unknown-plugin/files/raw", params={"path": "plugin.json"}).status_code == 404


@pytest.mark.parametrize(
    "bad_path",
    [
        "../secret.bin",
        "assets/../../secret.bin",
        "/etc/passwd",
        "foo\\..\\..\\secret.bin",
        "bad\x00name.bin",
    ],
)
def test_raw_download_rejects_traversal(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, bad_path: str) -> None:
    _setup_plugin(tmp_path, monkeypatch)
    with _make_client() as client:
        res = client.get("/api/plugins/demo-plugin/files/raw", params={"path": bad_path})
        assert res.status_code == 400


def test_raw_download_rejects_symlink_escape(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    plugin_dir, outside = _setup_plugin(tmp_path, monkeypatch)
    file_link = plugin_dir / "escape.bin"
    dir_link = plugin_dir / "linked-dir"
    outside_dir = tmp_path / "outside-dir"
    outside_dir.mkdir()
    (outside_dir / "inner.bin").write_bytes(b"SECRET-INNER")
    file_link.symlink_to(outside)
    dir_link.symlink_to(outside_dir)

    with _make_client() as client:
        assert client.get("/api/plugins/demo-plugin/files/raw", params={"path": "escape.bin"}).status_code == 403
        assert client.get("/api/plugins/demo-plugin/files/raw", params={"path": "linked-dir/inner.bin"}).status_code == 403


def test_content_disposition_sanitization() -> None:
    evil = 'sub/dir/report"evil\r\nX-Injected: 1;bad\\name.bin'
    header = routes_skills._content_disposition_attachment(evil)
    assert "\r" not in header
    assert "\n" not in header
    assert header == 'attachment; filename="name.bin"'

    quoted = 'a"b;c\r\n.txt'
    header_q = routes_skills._content_disposition_attachment(quoted)
    assert header_q == 'attachment; filename="abc.txt"'

    unicode_name = "说明文档.png"
    header_u = routes_skills._content_disposition_attachment(unicode_name)
    assert header_u.startswith('attachment; filename="download.png"; filename*=UTF-8\'\'')
    assert "%E8%AF%B4%E6%98%8E%E6%96%87%E6%A1%A3.png" in header_u

    assert routes_skills._content_disposition_attachment("") == 'attachment; filename="download"'
