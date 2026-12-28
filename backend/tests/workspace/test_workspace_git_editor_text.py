"""Central SCM Diff reads exact editor text without changing existing preview/raw reads."""
from __future__ import annotations

import hashlib

import pytest

from backend.tests.workspace.test_workspace_file_git_root import editor_server, executor_host, git, git_root_server
from backend.workspace.text_codec import encode_text


async def text_side(server, file, source, side, **extra):
    return await server.client.get("/api/workspace/git/file", params={**server.params,
        "path": server.selected.as_uri(), "file": file, "source": source, "side": side,
        "format": "text", **extra})


@pytest.mark.asyncio
@pytest.mark.parametrize("encoding", ["gbk", "utf16be"])
async def test_git_editor_text_retains_head_index_and_disk_codec_bytes(git_root_server, encoding):
    server, root = git_root_server, git_root_server.selected
    baseline = encode_text("HEAD 中文\r\n", encoding).raw
    index = encode_text("index 中文\r\n", encoding).raw
    working = encode_text("disk 中文\r\n", encoding).raw
    (root / "codec.txt").write_bytes(baseline)
    git(root, "add", "codec.txt")
    git(root, "commit", "--no-gpg-sign", "-m", "Seed encoded SCM sides")
    (root / "codec.txt").write_bytes(index)
    git(root, "add", "codec.txt")
    (root / "codec.txt").write_bytes(working)

    for source, side, expected, raw in (("staged", "old", "HEAD 中文\r\n", baseline),
        ("staged", "new", "index 中文\r\n", index), ("unstaged", "old", "index 中文\r\n", index),
        ("unstaged", "new", "disk 中文\r\n", working)):
        response = await text_side(server, "codec.txt", source, side, encoding=encoding)
        assert response.status_code == 200, response.text
        assert response.json() == {"path": "codec.txt", "name": "codec.txt", "content": expected,
            "encoding": encoding, "byte_hash": hashlib.sha256(raw).hexdigest(), "size_bytes": len(raw),
            **{key: server.params[key] for key in ("session_id", "conversation_id", "environment_id")},
            "path_uri": (root / "codec.txt").as_uri()}
    raw_response = await server.client.get("/api/workspace/git/file", params={**server.params,
        "path": root.as_uri(), "file": "codec.txt", "source": "staged", "side": "new", "format": "raw"})
    assert raw_response.status_code == 200 and raw_response.content == index
    assert raw_response.headers["cache-control"] == "no-cache"
    assert (root / "codec.txt").read_bytes() == working


@pytest.mark.asyncio
async def test_git_editor_text_keeps_absent_and_whitespace_sides_and_rename_baseline(git_root_server):
    server, root = git_root_server, git_root_server.selected
    (root / "deleted.txt").write_bytes(b"delete baseline\r\n")
    (root / "before.txt").write_bytes(b"rename baseline\r\n")
    git(root, "add", "deleted.txt", "before.txt")
    git(root, "commit", "--no-gpg-sign", "-m", "Seed deleted and renamed sides")
    git(root, "rm", "deleted.txt")
    git(root, "mv", "before.txt", "after.txt")
    (root / "added.txt").write_bytes(b" \r\n\t\n")
    git(root, "add", "added.txt")
    status = git(root, "status", "--porcelain=v1", "-z")
    for file, side, expected, name in (("added.txt", "old", "", "added.txt"),
        ("added.txt", "new", " \r\n\t\n", "added.txt"), ("deleted.txt", "new", "", "deleted.txt"),
        ("deleted.txt", "old", "delete baseline\r\n", "deleted.txt"),
        ("after.txt", "old", "rename baseline\r\n", "before.txt")):
        response = await text_side(server, file, "staged", side, encoding="utf8")
        assert response.status_code == 200, response.text
        assert response.json()["content"] == expected and response.json()["name"] == name
        assert response.json()["size_bytes"] == len(expected.encode())
    assert git(root, "status", "--porcelain=v1", "-z") == status


@pytest.mark.asyncio
async def test_git_editor_text_keeps_owner_and_sensitive_gates_and_reports_invalid_codec(git_root_server):
    server, root = git_root_server, git_root_server.selected
    invalid = await text_side(server, "same.txt", "head", "old", encoding="invented-codec")
    assert invalid.status_code == 422 and "Unsupported text encoding" in invalid.text
    server.git_starts.clear()
    stale = await text_side(server, "same.txt", "head", "old", conversation_id="stale-conversation")
    assert stale.status_code == 409 and "owner is stale" in stale.text
    assert not server.git_starts
    (root / ".mcp.json").write_bytes(b"{}\n")
    git(root, "add", ".mcp.json")
    denied = await text_side(server, ".mcp.json", "staged", "new")
    assert denied.status_code == 403, denied.text
    assert not server.git_starts
