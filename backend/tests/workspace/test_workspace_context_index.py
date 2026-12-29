import asyncio
import threading

import pytest

from backend.workspace.context import WorkspaceContext


@pytest.mark.asyncio
async def test_workspace_index_keeps_regular_data_source_and_prunes_dependencies_and_binary_files(tmp_path):
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "app.py").write_text("print('ok')", encoding="utf-8")
    for dirname in [".conda", "data", "checkpoints", "node_modules", ".ipynb_checkpoints"]:
        folder = tmp_path / dirname
        folder.mkdir()
        (folder / "ignored.py").write_text("print('skip')", encoding="utf-8")
    (tmp_path / "model.pt").write_text("binary-ish", encoding="utf-8")

    ctx = WorkspaceContext(tmp_path)
    metadata = await ctx.initialize()

    assert metadata.file_count == 3
    assert [path.replace("\\", "/") for path in sorted(ctx.get_file_list(limit=50_000))] == ["checkpoints/ignored.py", "data/ignored.py", "src/app.py"]
    assert not ctx.index_truncated


@pytest.mark.asyncio
async def test_workspace_index_stops_at_configured_cap(tmp_path):
    for index in range(5):
        (tmp_path / f"file-{index}.txt").write_text(str(index), encoding="utf-8")

    ctx = WorkspaceContext(tmp_path, max_index_files=3)
    metadata = await ctx.initialize()

    assert metadata.file_count == 3
    assert ctx.index_truncated
    summary = ctx.get_project_summary()
    assert "已截断到前 3 个文件" in summary


@pytest.mark.asyncio
async def test_workspace_index_uses_gitignore_wildmatch_semantics(tmp_path):
    (tmp_path / ".gitignore").write_text(
        "\n".join([
            "*.log",
            "!important.log",
            "/root-only.txt",
            "cache/",
            "generated/*",
            "!generated/keep.txt",
            "docs/**/*.tmp",
        ]),
        encoding="utf-8",
    )
    files = {
        "app.log": "ignored glob",
        "important.log": "negation keeps this",
        "root-only.txt": "root anchored ignore",
        "nested/root-only.txt": "nested path is not root anchored",
        "cache/ignored.py": "directory rule",
        "nested/cache/ignored.py": "directory rule at any depth",
        "generated/drop.py": "ignored child",
        "generated/keep.txt": "negated child",
        "docs/top.tmp": "recursive glob",
        "docs/nested/deep.tmp": "recursive glob",
        "src/keep.tmp": "outside recursive glob",
    }
    for relative_path, content in files.items():
        target = tmp_path / relative_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")

    ctx = WorkspaceContext(tmp_path)
    await ctx.initialize()

    indexed = {path.replace("\\", "/") for path in ctx.get_file_list(limit=50_000)}
    assert indexed == {
        ".gitignore",
        "important.log",
        "nested/root-only.txt",
        "generated/keep.txt",
        "src/keep.tmp",
    }


@pytest.mark.asyncio
async def test_workspace_reports_only_minicode_project_instructions(tmp_path):
    (tmp_path / "CLAUDE.md").write_text("external instructions", encoding="utf-8")
    context = WorkspaceContext(tmp_path)
    await context.initialize()
    assert context.to_dict()["has_project_instructions"] is False

    rules = tmp_path / ".minicode" / "rules"
    rules.mkdir(parents=True)
    (rules / "python.md").write_text("MiniCode instructions", encoding="utf-8")
    context = WorkspaceContext(tmp_path)
    await context.initialize()
    assert context.to_dict()["has_project_instructions"] is True


@pytest.mark.asyncio
@pytest.mark.parametrize("worker_error", [False, True])
async def test_cancelled_metadata_retains_the_worker_and_stops_walking(tmp_path, monkeypatch, worker_error):
    for i in range(32):
        (tmp_path / f"sample-{i}.py").write_text("sample", encoding="utf-8")
    context = WorkspaceContext(tmp_path)
    walk = context._iter_visible_files
    started, release, stopped = threading.Event(), threading.Event(), threading.Event()
    visited = []

    def held(*args, **kwargs):
        try:
            for item in walk(*args, **kwargs):
                visited.append(item)
                if len(visited) == 2:
                    started.set()
                    assert release.wait(5)
                    if worker_error:
                        raise OSError("read failed during cancellation")
                yield item
        finally:
            stopped.set()

    monkeypatch.setattr(context, "_iter_visible_files", held)
    task = asyncio.create_task(context.initialize())
    try:
        assert await asyncio.to_thread(started.wait, 3)
        for _ in range(2):
            task.cancel()
            await asyncio.sleep(0)
        settled_early = task.done()
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 5)
        assert await asyncio.to_thread(stopped.wait, 3)
    assert not settled_early
    assert len(visited) == 2
    assert context.metadata.file_count == context.metadata.total_size == 0


@pytest.mark.asyncio
async def test_workspace_walk_refreshes_protected_roots_on_each_request(tmp_path, monkeypatch):
    from backend.security import sensitive_files

    a, b = tmp_path / "a", tmp_path / "b"
    for root in (a, b):
        root.mkdir()
        (root / "file.py").write_text("one", encoding="utf-8")
    (a / ".vscode").mkdir()
    (a / ".vscode" / "settings.json").write_text("{}", encoding="utf-8")
    reads = []
    protected = a

    def roots():
        reads.append(protected)
        return (protected,)

    monkeypatch.setattr(sensitive_files, "application_state_roots", roots)
    context = WorkspaceContext(tmp_path)
    snapshot = await context.initialize()
    assert (snapshot.file_count, snapshot.total_size) == (1, 3)
    assert reads == [a]
    protected = b
    assert context.get_file_list() == ["a/file.py"]
    assert reads == [a, b]
