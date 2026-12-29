"""
模糊文件搜索引擎（MiniCode 实现）。

特性：
- 评分算法：边界匹配、CamelCase、连续字符
- 字符位图预过滤
- Top-k 结果
- 测试文件惩罚
"""

from __future__ import annotations

import logging
import os
import stat
from collections import OrderedDict
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
import threading
from typing import Callable, Literal, Optional

from pathspec.gitignore import GitIgnoreSpec

from backend.security.sensitive_files import (
    application_state_roots,
    is_protected_write_path,
    registered_managed_workspace_roots,
)
from backend.workspace.path_filters import is_windows_reserved_path

logger = logging.getLogger(__name__)

_IGNORE_DIRS = {
    ".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build",
    ".idea", ".vscode", ".pytest_cache", ".mypy_cache", ".ruff_cache",
}
_IndexedFile = tuple[Path, str, frozenset[str], bool]


def _ancestor_gitignore_specs(root: Path) -> tuple[tuple[Path, GitIgnoreSpec], ...]:
    """Collect parent `.gitignore` and `.git/info/exclude` specs up to the repo root."""
    resolved = root.resolve() if hasattr(root, "resolve") else root
    ancestors: list[Path] = []
    repo_root: Path | None = None
    current = resolved
    for _ in range(64):
        git_marker = current / ".git"
        if hasattr(git_marker, "exists") and git_marker.exists():
            repo_root = current
            if current != resolved:
                ancestors.append(current)
            break
        if current != resolved:
            ancestors.append(current)
        if current.parent == current:
            break
        current = current.parent
    specs: list[tuple[Path, GitIgnoreSpec]] = []
    if repo_root is not None:
        exclude_file = repo_root / ".git" / "info" / "exclude"
        try:
            lines = exclude_file.read_text(encoding="utf-8", errors="replace").splitlines()
            if lines:
                specs.append((repo_root, GitIgnoreSpec.from_lines(lines)))
        except OSError:
            pass
    for directory in reversed(ancestors):
        try:
            lines = (directory / ".gitignore").read_text(encoding="utf-8", errors="replace").splitlines()
            if lines:
                specs.append((directory, GitIgnoreSpec.from_lines(lines)))
        except OSError:
            pass
    return tuple(specs)


def iter_search_paths(
    root: Path,
    *,
    include_hidden: bool = False,
    ignore_dirs: set[str] = _IGNORE_DIRS,
    ignore_rules: Literal["all", "directories", "none"] = "all",
    check_cancelled: Callable[[], None] | None = None,
    ignore_os_errors: bool = False,
) -> Iterator[tuple[Path, bool]]:
    """Walk searchable files and folders, pruning ignored and linked directories."""
    resolved_root = root.resolve() if hasattr(root, "resolve") else root
    initial_specs = _ancestor_gitignore_specs(resolved_root) if ignore_rules != "none" else ()
    pending: list[tuple[Path, tuple[tuple[Path, GitIgnoreSpec], ...]]] = [(root, initial_specs)]
    while pending:
        if check_cancelled is not None:
            check_cancelled()
        directory, ignore_specs = pending.pop()
        ignore_lines = []
        if ignore_rules != "none":
            try:
                ignore_lines = (directory / ".gitignore").read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError:
                pass
        if ignore_lines:
            ignore_specs = (*ignore_specs, (directory, GitIgnoreSpec.from_lines(ignore_lines)))

        try:
            scandir_ctx = os.scandir(directory)
        except OSError:
            if ignore_os_errors:
                continue
            raise
        with scandir_ctx as entries:
            for entry in entries:
                if check_cancelled is not None:
                    check_cancelled()
                try:
                    if (not include_hidden and entry.name.startswith(".")) or entry.is_symlink():
                        continue
                    path = Path(entry.path)
                    if os.name == "nt" and is_windows_reserved_path(path.name):
                        continue
                    is_dir = entry.is_dir(follow_symlinks=False)
                    if is_dir and (
                        entry.name.casefold() in ignore_dirs
                        or (os.name == "nt" and entry.stat(follow_symlinks=False).st_reparse_tag == stat.IO_REPARSE_TAG_MOUNT_POINT)
                    ):
                        continue
                except OSError:
                    if ignore_os_errors:
                        continue
                    raise

                ignored = False
                resolved_path: Path | None = None
                for base, spec in ignore_specs:
                    try:
                        relative = path.relative_to(base).as_posix() + ("/" if is_dir else "")
                    except ValueError:
                        if resolved_path is None:
                            try:
                                resolved_path = resolved_root / path.relative_to(root)
                            except ValueError:
                                resolved_path = path.resolve()
                        try:
                            relative = resolved_path.relative_to(base).as_posix() + ("/" if is_dir else "")
                        except ValueError:
                            continue
                    decision = spec.check_file(relative).include
                    if decision is not None:
                        ignored = decision
                if ignored and (is_dir or ignore_rules == "all"):
                    continue
                if is_dir:
                    pending.append((path, ignore_specs))
                    yield path, True
                else:
                    try:
                        if entry.is_file(follow_symlinks=False):
                            yield path, False
                    except OSError:
                        if ignore_os_errors:
                            continue
                        raise


@dataclass
class FuzzyMatch:
    """模糊匹配结果"""
    path: Path
    score: float
    matched_indices: list[int]  # 匹配字符的索引位置
    match_type: Literal["file", "directory"] = "file"


class FuzzySearchEngine:
    """
    模糊文件搜索引擎。

    评分算法（自有设计）：
    - 边界匹配（路径分隔符、单词边界）：+10 分
    - CamelCase 匹配：+8 分
    - 连续字符匹配：每个连续字符 +5 分
    - 测试文件惩罚：-20 分
    - 基础匹配：+1 分
    """

    # 评分权重
    SCORE_BOUNDARY = 10
    SCORE_CAMEL_CASE = 8
    SCORE_CONSECUTIVE = 5
    SCORE_BASE = 1
    PENALTY_TEST_FILE = -20

    def __init__(self, workspace_root: Path):
        """
        初始化搜索引擎。

        Args:
            workspace_root: 工作区根目录
        """
        self.workspace_root = workspace_root.resolve()
        self._generation = 0
        self._file_cache: tuple[int, tuple[_IndexedFile, ...]] = (-1, ())

        logger.info(f"Initialized fuzzy search engine for {workspace_root}")

    def search(
        self,
        query: str,
        max_results: int = 20,
        include_tests: bool = True,
        is_allowed: Callable[[Path], bool] | None = None,
        *,
        include_directories: bool = False,
        check_cancelled: Callable[[], None] | None = None,
    ) -> list[FuzzyMatch]:
        """
        执行模糊搜索。

        Args:
            query: 搜索查询
            max_results: 最大结果数
            include_tests: 是否包含测试文件

        Returns:
            匹配结果列表（按分数降序）
        """
        stripped = str(query or "").strip()
        if not stripped or isinstance(max_results, bool) or max_results <= 0:
            return []

        query_lower = stripped.lower()

        # 刷新文件缓存
        generation, files = self._file_cache
        if generation != self._generation:
            files = self._refresh_file_cache(check_cancelled=check_cancelled)

        # The cache stores the normalized path and its character index once.
        # Rebuilding those sets for every query made repeated searches scale
        # with both the tree size and the query count.
        query_chars = set(query_lower)

        # 评分和排序
        matches: list[FuzzyMatch] = []

        for idx, (path, path_str, path_chars, is_dir) in enumerate(files):
            if check_cancelled is not None and (idx & 255) == 0:
                check_cancelled()
            if is_dir and not include_directories:
                continue
            # 快速检查：查询中的所有字符是否都在路径中
            if not query_chars.issubset(path_chars):
                continue
            match = self._score_match(
                path,
                query_lower,
                path_str=path_str,
                match_type="directory" if is_dir else "file",
            )
            if match is not None:
                if not is_dir and self._is_test_file(path, path_str=path_str):
                    if not include_tests:
                        continue
                    match.score += self.PENALTY_TEST_FILE

                matches.append(match)

        # 按分数降序排序，取 top-k
        matches.sort(key=lambda m: (-m.score, m.path.as_posix()))
        # Resolve live targets at the result boundary, in ranking order. Indexing
        # every Windows file paid that cost even for paths no query would return,
        # and an index-time permission decision went stale when links changed.
        application_roots = application_state_roots()
        resolved_workspace = self.workspace_root.resolve()
        managed_roots = (
            registered_managed_workspace_roots()
            if any(resolved_workspace.is_relative_to(root) for root in application_roots)
            else ()
        )
        permitted_matches: list[FuzzyMatch] = []
        for match in matches:
            if check_cancelled is not None:
                check_cancelled()
            if len(permitted_matches) == max_results:
                break
            if is_protected_write_path(
                match.path,
                application_roots=application_roots,
                managed_roots=managed_roots,
            ):
                continue
            if is_allowed is not None and not is_allowed(match.path):
                continue
            permitted_matches.append(match)
        return permitted_matches[:max_results]

    def invalidate_cache(self) -> None:
        """使文件缓存失效"""
        self._generation += 1
        logger.debug("File cache invalidated")

    def warm_cache(self, *, check_cancelled: Callable[[], None] | None = None) -> int:
        """Pre-populate the index for this root if stale."""
        generation, files = self._file_cache
        if generation != self._generation:
            files = self._refresh_file_cache(check_cancelled=check_cancelled)
        return len(files)

    def _refresh_file_cache(
        self,
        *,
        check_cancelled: Callable[[], None] | None = None,
    ) -> tuple[_IndexedFile, ...]:
        """Publish a complete index; invalidation during a scan remains effective."""
        generation = self._generation
        prefix_length = len(self.workspace_root.as_posix().rstrip("/") + "/")
        entries: list[_IndexedFile] = []
        for path, is_dir in iter_search_paths(
            self.workspace_root,
            check_cancelled=check_cancelled,
        ):
            normalized = path.as_posix()[prefix_length:]
            entries.append((path, normalized, frozenset(normalized.lower()), is_dir))
        snapshot = tuple(entries)
        self._file_cache = (generation, snapshot)
        logger.info("Refreshed file cache: %d entries", len(snapshot))
        return snapshot


    def _score_match(
        self,
        path: Path,
        query: str,
        *,
        path_str: str | None = None,
        match_type: Literal["file", "directory"] = "file",
    ) -> Optional[FuzzyMatch]:
        """
        计算匹配分数。

        Args:
            path: 文件路径
            query: 查询字符串（小写）

        Returns:
            匹配结果，如果不匹配则返回 None
        """
        if not query:
            return None
        path_str = path_str or path.relative_to(self.workspace_root).as_posix()
        path_lower = path_str.lower()
        # Most paths preserve their length when lowercased. Only expanding
        # characters (e.g. İ) need a map back to the original highlights.
        original_indices = None
        if len(path_lower) != len(path_str):
            original_indices = [index for index, char in enumerate(path_str) for _ in char.lower()]

        matched_indices: list[int] = []
        start = 0
        for char in query:
            lower_idx = path_lower.find(char, start)
            if lower_idx < 0:
                return None
            start = lower_idx + 1
            path_idx = original_indices[lower_idx] if original_indices is not None else lower_idx
            if not matched_indices or matched_indices[-1] != path_idx:
                matched_indices.append(path_idx)

        # 计算分数
        score = 0.0

        for i, idx in enumerate(matched_indices):
            # 基础分数
            score += self.SCORE_BASE

            # 边界匹配（路径分隔符后、单词开头）
            if idx == 0 or path_str[idx - 1] in ("/", "\\", "_", "-", "."):
                score += self.SCORE_BOUNDARY

            # CamelCase 匹配
            elif idx > 0 and path_str[idx].isupper() and path_str[idx - 1].islower():
                score += self.SCORE_CAMEL_CASE

            # 连续字符匹配
            if i > 0 and matched_indices[i] == matched_indices[i - 1] + 1:
                score += self.SCORE_CONSECUTIVE

        # 完全匹配奖励
        if path_lower == query:
            score += 100

        # 文件名匹配奖励（比路径匹配更重要）
        filename_lower = path.name.lower()
        if query in filename_lower:
            score += 50

        return FuzzyMatch(
            path=path,
            score=score,
            matched_indices=matched_indices,
            match_type=match_type,
        )

    def _is_test_file(self, path: Path, *, path_str: str | None = None) -> bool:
        """Use the indexed relative path when available, or derive it for executor callers."""
        relative = path_str or path.relative_to(self.workspace_root).as_posix()
        *directories, name = relative.lower().split("/")
        if any(part in {"tests", "test", "__tests__"} for part in directories):
            return True
        return any(pattern in name for pattern in ("test_", "_test.", ".test.", "spec.", ".spec."))


# Multi-root LRU cache so concurrent multi-root fuzzy searches never thrash a single global slot.
_GLOBAL_ENGINES_MAX = 32
_GLOBAL_ENGINES: OrderedDict[Path, FuzzySearchEngine] = OrderedDict()
_GLOBAL_ENGINES_LOCK = threading.Lock()
_global_engine: Optional[FuzzySearchEngine] = None


def get_global_fuzzy_search(workspace_root: Optional[Path] = None) -> FuzzySearchEngine:
    """获取指定根目录的模糊搜索引擎实例（多根 LRU 缓存）。"""
    global _global_engine

    resolved_root = workspace_root.resolve() if workspace_root is not None else Path.cwd().resolve()

    with _GLOBAL_ENGINES_LOCK:
        engine = _GLOBAL_ENGINES.get(resolved_root)
        if engine is not None:
            _GLOBAL_ENGINES.move_to_end(resolved_root)
        else:
            engine = FuzzySearchEngine(resolved_root)
            _GLOBAL_ENGINES[resolved_root] = engine
            while len(_GLOBAL_ENGINES) > _GLOBAL_ENGINES_MAX:
                _GLOBAL_ENGINES.popitem(last=False)
        _global_engine = engine
        return engine


def invalidate_global_fuzzy_search(workspace_root: Optional[Path] = None) -> None:
    """使指定根目录（或全部已缓存根目录）的模糊搜索引擎缓存失效。"""
    with _GLOBAL_ENGINES_LOCK:
        if workspace_root is not None:
            resolved = workspace_root.resolve()
            engine = _GLOBAL_ENGINES.get(resolved)
            if engine is not None:
                engine.invalidate_cache()
            return
        for engine in _GLOBAL_ENGINES.values():
            engine.invalidate_cache()
