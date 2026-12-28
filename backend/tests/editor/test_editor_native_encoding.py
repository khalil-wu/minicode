"""Real native conversion bytes and editor CAS on local and Source executors."""
from __future__ import annotations

import asyncio
from functools import lru_cache
import gzip
import hashlib
import json
from pathlib import Path
import tomllib

from fastapi import HTTPException
import pytest

from backend.tests.executor.test_executor_editor_api import editor_server
from backend.tests.executor.test_executor_tool_admission import executor_host
from backend.workspace.models import WorkspaceFileResponse
from backend.workspace.service import WorkspaceService
from backend.workspace.text_codec import (
    TextCodecError, byte_hash, canonical_encoding, decode_text, encode_text, supported_encodings,
)


@lru_cache(maxsize=1)
def native_golden():
    with gzip.open(Path(__file__).parents[1] / "fixtures/editor_encoding/native_golden.json.gz", "rt", encoding="utf-8") as source:
        return json.load(source)


@lru_cache(maxsize=1)
def native_stream_golden():
    return json.loads((Path(__file__).parents[1] / "fixtures/editor_encoding/native_stream_golden.json").read_text())


@pytest.mark.parametrize("case", native_stream_golden()["records"], ids=lambda case: case["name"])
def test_native_utf8bom_read_stream_chunk_boundaries(case):
    raw = b"\xef\xbb\xbf" + b"A" * case["padding_length"] + bytes.fromhex(case["before_hex"] + case["after_hex"])
    decoded = decode_text(raw, "utf8bom")
    assert decoded.content == "A" * case["padding_length"] + case["expected_suffix"]
    assert decoded.byte_hash == case["raw_byte_hash"]
    assert WorkspaceService.content_hash(decoded.content) == case["expected_content_hash"]


@pytest.mark.parametrize("encoding", supported_encodings())
def test_all_native_encoding_bytes_and_malformed_decoding(encoding):
    golden = native_golden()
    expected = golden["codecs"][encoding]
    for text, encoded in zip(golden["texts"], expected["encode"], strict=True):
        assert encode_text(text, encoding).raw.hex() == encoded
    for raw, decoded in zip(golden["raw"], expected["decode"], strict=True):
        assert decode_text(bytes.fromhex(raw), encoding).content == decoded


@pytest.mark.parametrize("alias,canonical", [
    ("UTF-8", "utf8"), ("utf_8_bom", "utf8bom"), ("UTF-16LE", "utf16le"),
    ("latin1", "iso88591"), ("ISO-8859-1:1987", "iso88591"), ("cp932", "shiftjis"),
    ("windows-932", "shiftjis"), ("CP936", "gb2312"), ("cp949", "euckr"),
    ("KOI8-RU", "koi8ru"), ("KOI8-T", "koi8t"),
])
def test_native_aliases_keep_distinct_canonical_tables(alias, canonical):
    assert canonical_encoding(alias) == canonical


def test_native_bom_and_unicode_replacement_rules():
    for encoding, prefix in (("utf8bom", b"\xef\xbb\xbf"), ("utf16le", b"\xff\xfe"), ("utf16be", b"\xfe\xff")):
        assert encode_text("", encoding).raw == prefix
        raw = encode_text("中文😀\r\n", encoding).raw
        assert decode_text(raw).encoding == encoding
        assert decode_text(raw).content == "中文😀\r\n"
    assert decode_text(b"\xef\xbb\xbfA", "utf8").encoding == "utf8bom"
    assert decode_text(b"\xff\xfeA\x00\xff").content == "A"
    assert decode_text(b"\xe4\xb0s", "utf8").content == "\ufffds"
    assert decode_text(b"\xe4\xb0s", "utf8bom").content == "\ufffd\ufffds"
    assert decode_text(b"\xe4\xb0", "utf8bom").content == "\ufffd"
    with pytest.raises(TextCodecError, match="Only UTF-8"):
        decode_text(b"\xff")
    with pytest.raises(TextCodecError, match="Unsupported"):
        decode_text(b"ASCII", "invented-codec")


def test_native_codec_resources_are_in_backend_wheel_package_data():
    from setuptools.command.build_py import build_py
    from setuptools.dist import Distribution
    import backend.workspace.text_codec as codec

    project = Path(__file__).resolve().parents[3]
    configuration = tomllib.loads((project / "pyproject.toml").read_text())
    resources = configuration["tool"]["setuptools"]["package-data"]["backend.workspace"]
    package = Path(codec.__file__).parent
    distribution = Distribution({"packages": ["backend.workspace"], "package_dir": {"backend.workspace": str(package)},
        "package_data": {"backend.workspace": resources}})
    command = build_py(distribution)
    command.finalize_options()
    included = {name for _package, _source, _build, names in command.get_data_files_without_manifest() for name in names}
    assert {"text_codec_tables.json.gz", "text_codec_tables.LICENSE"} <= included


def test_editor_read_uses_raw_size_bom_and_semantic_hash(tmp_path):
    service = WorkspaceService(get_workspace_root=lambda: tmp_path)
    raw = b"\xff\xfe" + "中文\r\n".encode("utf-16le") + b"\xff"
    (tmp_path / "text.txt").write_bytes(raw)
    file = service.read_file("text.txt")
    assert file.content == "中文\r\n" and file.encoding == "utf16le"
    assert file.byte_hash == byte_hash(raw) and file.size_bytes == len(raw)
    assert file.content_hash == hashlib.sha256(file.content.encode("utf-8")).hexdigest()
    (tmp_path / "text.txt").write_bytes(b"\xff")
    with pytest.raises(HTTPException) as error:
        service.read_file("text.txt")
    assert error.value.status_code == 400
    assert service.read_file("text.txt", encoding="latin1").content == "ÿ"
    assert service.read_file("text.txt", encoding="UTF-8").content == "\ufffd"


def test_editor_byte_cas_precedes_source_decoding_and_semantic_cas(tmp_path):
    service = WorkspaceService(get_workspace_root=lambda: tmp_path)
    target = tmp_path / "same.txt"
    target.write_bytes(b"same\r\n")
    before = service.read_file("same.txt")
    raw = b"\xef\xbb\xbfsame\r\n"
    target.write_bytes(raw)
    assert service.read_file("same.txt").content_hash == before.content_hash
    with pytest.raises(HTTPException) as error:
        service.compare_and_write_file("same.txt", before.content_hash, "bad", expected_byte_hash=before.byte_hash,
            source_encoding="invented-source", encoding="invented-target")
    assert error.value.status_code == 409
    assert error.value.detail["actual_byte_hash"] == byte_hash(raw)
    assert target.read_bytes() == raw
    with pytest.raises(HTTPException) as error:
        service.compare_and_write_file("same.txt", "stale-semantic", "bad", expected_byte_hash=byte_hash(raw), source_encoding="utf8bom")
    assert error.value.status_code == 409 and "actual_hash" in error.value.detail
    assert target.read_bytes() == raw


def test_editor_source_encoding_is_independent_of_target_and_lossy_disk_baseline(tmp_path):
    service = WorkspaceService(get_workspace_root=lambda: tmp_path)
    target = tmp_path / "text.txt"
    raw = encode_text("中文\r\n", "gbk").raw
    target.write_bytes(raw)
    before = service.read_file("text.txt", encoding="GBK")
    with pytest.raises(HTTPException) as error:
        service.compare_and_write_file("text.txt", before.content_hash, "new", encoding="gbk", expected_byte_hash=before.byte_hash)
    assert error.value.status_code == 400 and target.read_bytes() == raw
    converted = service.compare_and_write_file("text.txt", before.content_hash, "中文😀\r\n", encoding="utf16be",
        source_encoding="gbk", expected_byte_hash=before.byte_hash)
    assert target.read_bytes() == b"\xfe\xff" + "中文😀\r\n".encode("utf-16be")
    assert converted.content == "中文😀\r\n" and converted.encoding == "utf16be"
    lossy = service.compare_and_write_file("text.txt", converted.content_hash, "Café 😀中文", encoding="latin1",
        source_encoding=converted.encoding, expected_byte_hash=converted.byte_hash)
    assert target.read_bytes() == b"Caf\xe9 ????"
    assert lossy.content == "Café ????" and lossy.encoding == "iso88591"
    assert lossy.content_hash == WorkspaceService.content_hash(lossy.content)
    assert lossy.byte_hash == byte_hash(target.read_bytes()) and lossy.size_bytes == len(target.read_bytes())


def test_editor_omitted_target_keeps_legacy_response_and_manual_payloads(tmp_path):
    service = WorkspaceService(get_workspace_root=lambda: tmp_path)
    target = tmp_path / "text.txt"
    saved = service.compare_and_write_file("text.txt", "", "\ufeffold\r\n", expected_byte_hash="")
    assert saved.content == "\ufeffold\r\n"
    assert saved.content_hash == WorkspaceService.content_hash(saved.content)
    assert target.read_bytes() == "\ufeffold\r\n".encode()
    payload = WorkspaceFileResponse(workspace_root=str(tmp_path), path="x", name="x", content="", content_hash="",
        size_bytes=0, modified_at="", language_hint="plaintext").model_dump()
    assert "encoding" not in payload and "byte_hash" not in payload
    target.write_bytes(b"\xff\xfe\x00\xd8")
    with pytest.raises(HTTPException) as error:
        service.read_file("text.txt")
    assert error.value.status_code == 400 and "valid Unicode" in error.value.detail


@pytest.mark.asyncio
async def test_http_editor_encoding_uses_captured_executor_and_real_lossy_baseline(editor_server):
    server = editor_server
    target = server.host.workspace / "same.txt"
    raw = encode_text("实际执行器中文\r\n", "gb18030").raw
    target.write_bytes(raw)
    read = await server.client.get("/api/workspace/file", params={**server.params, "path": "same.txt", "encoding": "GB18030"})
    assert read.status_code == 200, read.text
    before = read.json()
    assert before["content"] == "实际执行器中文\r\n" and before["encoding"] == "gb18030"
    assert before["path_uri"] == target.as_uri() and before["byte_hash"] == byte_hash(raw)
    assert before["size_bytes"] == len(raw)
    assert before["environment_id"] == server.params["environment_id"]
    invalid_source = await server.client.put("/api/workspace/file/compare-write", params=server.params,
        json={"path": before["path_uri"], "expected_hash": before["content_hash"], "expected_byte_hash": before["byte_hash"],
              "encoding": "gb18030", "content": "wrong source"})
    assert invalid_source.status_code == 400 and target.read_bytes() == raw
    saved = await server.client.put("/api/workspace/file/compare-write", params=server.params,
        json={"path": before["path_uri"], "expected_hash": before["content_hash"], "expected_byte_hash": before["byte_hash"],
              "source_encoding": "gb18030", "encoding": "latin1", "content": "Café 😀中文"})
    assert saved.status_code == 200, saved.text
    disk = saved.json()
    assert target.read_bytes() == b"Caf\xe9 ????" and disk["content"] == "Café ????"
    assert disk["encoding"] == "iso88591" and disk["size_bytes"] == len(target.read_bytes())
    assert disk["byte_hash"] == byte_hash(target.read_bytes())
    assert disk["content_hash"] == WorkspaceService.content_hash("Café ????")
    reread = await server.client.get("/api/workspace/file", params={**server.params, "path": "same.txt", "encoding": disk["encoding"]})
    assert reread.status_code == 200 and reread.json()["content_hash"] == disk["content_hash"], reread.text
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"


@pytest.mark.asyncio
async def test_http_byte_change_cas_and_competing_saves_keep_real_executor_lock(editor_server):
    server = editor_server
    target = server.host.workspace / "same.txt"
    read = await server.client.get("/api/workspace/file", params={**server.params, "path": "same.txt"})
    before = read.json()
    changed = b"\xef\xbb\xbf" + target.read_bytes()
    target.write_bytes(changed)
    stale = await server.client.put("/api/workspace/file/compare-write", params=server.params,
        json={"path": before["path_uri"], "expected_hash": before["content_hash"], "expected_byte_hash": before["byte_hash"],
              "source_encoding": "invented-source", "encoding": "utf8", "content": "wrong"})
    assert stale.status_code == 409 and stale.json()["detail"]["actual_byte_hash"] == byte_hash(changed)
    assert target.read_bytes() == changed
    current = (await server.client.get("/api/workspace/file", params={**server.params, "path": "same.txt"})).json()
    async def save(content):
        return await server.client.put("/api/workspace/file/compare-write", params=server.params,
            json={"path": current["path_uri"], "expected_hash": current["content_hash"], "expected_byte_hash": current["byte_hash"],
                  "source_encoding": current["encoding"], "encoding": "utf16le", "content": content})
    results = await asyncio.gather(save("first 中文"), save("second 中文"))
    assert sorted(response.status_code for response in results) == [200, 409]
    accepted = next(response.json() for response in results if response.status_code == 200)
    assert target.read_bytes() == encode_text(accepted["content"], "utf16le").raw
    assert accepted["byte_hash"] == byte_hash(target.read_bytes())
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"


@pytest.mark.asyncio
async def test_http_encoding_keeps_admission_stale_owner_and_legacy_utf8_errors(editor_server):
    server = editor_server
    target = server.host.workspace / "same.txt"
    target.write_bytes(b"\xff")
    default = await server.client.get("/api/workspace/file", params={**server.params, "path": "same.txt"})
    assert default.status_code == 400
    explicit = await server.client.get("/api/workspace/file", params={**server.params, "path": "same.txt", "encoding": "utf8"})
    assert explicit.status_code == 200 and explicit.json()["content"] == "\ufffd"
    unsupported = await server.client.get("/api/workspace/file", params={**server.params, "path": "same.txt", "encoding": "invented-codec"})
    assert unsupported.status_code == 400
    (server.host.workspace / ".mcp.json").write_bytes(b"protected")
    protected = await server.client.get("/api/workspace/file", params={**server.params, "path": ".mcp.json", "encoding": "latin1"})
    assert protected.status_code == 403
    stale = await server.client.get("/api/workspace/file", params={**server.params, "environment_id": "stale-environment",
        "path": "same.txt", "encoding": "latin1"})
    assert stale.status_code == 409
    assert target.read_bytes() == b"\xff" and (server.view / "same.txt").read_text() == "controller must remain untouched\n"
