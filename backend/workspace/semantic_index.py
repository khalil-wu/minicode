"""Local hybrid BM25 + TF-IDF semantic codebase indexer and retriever.

Uses an incremental inverted index (`token -> chunk_ids`), TTL-debounced disk
refresh, lazy on-demand TF-IDF norm computation over posting candidates only,
lazy snippet reading from disk for top-K hits (avoiding in-memory full-codebase
text retention), and bounded LRU + idle eviction across workspaces.
"""

from __future__ import annotations

from collections import Counter, OrderedDict
from dataclasses import dataclass
import math
import os
from pathlib import Path
import re
import threading
import time
from typing import Any

_IGNORED_DIRS = frozenset(
    {
        ".git",
        "node_modules",
        ".venv",
        "venv",
        "dist",
        "build",
        "__pycache__",
        ".mypy_cache",
        ".pytest_cache",
        "target",
        "output",
        ".tmp",
        ".next",
        ".turbo",
    }
)
_SOURCE_EXTENSIONS = frozenset(
    {
        ".py",
        ".ts",
        ".tsx",
        ".js",
        ".jsx",
        ".mts",
        ".cts",
        ".go",
        ".rs",
        ".java",
        ".kt",
        ".swift",
        ".rb",
        ".php",
        ".c",
        ".cc",
        ".cpp",
        ".h",
        ".hpp",
        ".cs",
        ".sql",
        ".sh",
        ".zsh",
        ".md",
        ".json",
        ".yaml",
        ".yml",
        ".toml",
    }
)
_MAX_FILE_BYTES = 256 * 1024
_MAX_INDEX_FILES = 6000
_MAX_CHUNKS_PER_WORKSPACE = 20_000
_MAX_CACHED_WORKSPACES = 4
_MAX_GLOBAL_CHUNKS = 40_000
_REFRESH_TTL_SECONDS = 2.0
_IDLE_EVICT_SECONDS = 300.0
_MAX_NORM_CACHE_ENTRIES = 8192
_CHUNK_MAX_LINES = 45
_CHUNK_OVERLAP_LINES = 10
_TEST_PATH_RE = re.compile(r"(?:^|/)(?:tests?|__tests__)/|\.(?:test|spec)\.|_test\.py$|/test_[^/]+\.py$")

_SYMBOL_BOUNDARY_RE = re.compile(
    r"""^[ \t]*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:def|class|function|interface|type|enum|struct|impl|fn|func|pub\s+(?:async\s+)?fn|pub\s+(?:struct|enum|trait))\s+([A-Za-z_][A-Za-z0-9_]*)"""
)
_IDENT_RE = re.compile(r"[A-Za-z0-9_]+")
_CAMEL_BOUNDARY_RE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")


def split_code_tokens(text: str) -> list[str]:
    """Tokenize identifiers and prose into normalized camelCase/snake_case terms."""
    tokens: list[str] = []
    for raw in _IDENT_RE.findall(text):
        lower_full = raw.lower()
        if len(lower_full) >= 2:
            tokens.append(lower_full)
        for part in raw.split("_"):
            if not part:
                continue
            for camel in _CAMEL_BOUNDARY_RE.split(part):
                norm = camel.lower()
                if len(norm) >= 2 and norm != lower_full:
                    tokens.append(norm)
    return tokens


@dataclass(frozen=True, slots=True)
class CodeChunk:
    """Compact index entry; source text is read lazily from disk for top-K hits."""

    path: str
    start_line: int
    end_line: int
    symbol: str
    tf: dict[str, int]
    length: int
    path_symbol_tokens: frozenset[str]
    is_test: bool


def _chunk_source_file(rel_path: str, source: str) -> list[CodeChunk]:
    lines = source.splitlines()
    if not lines:
        return []

    boundaries: list[tuple[int, str]] = []
    for idx, line in enumerate(lines):
        m = _SYMBOL_BOUNDARY_RE.match(line)
        if m:
            boundaries.append((idx, m.group(1)))

    spans: list[tuple[int, int, str]] = []
    if not boundaries:
        spans.append((0, len(lines), Path(rel_path).name))
    else:
        if boundaries[0][0] > 0:
            spans.append((0, boundaries[0][0], Path(rel_path).name))
        for b_idx, (start, symbol) in enumerate(boundaries):
            end = boundaries[b_idx + 1][0] if b_idx + 1 < len(boundaries) else len(lines)
            spans.append((start, end, symbol))

    is_test = bool(_TEST_PATH_RE.search(rel_path))
    chunks: list[CodeChunk] = []
    for span_start, span_end, symbol in spans:
        cur = span_start
        while cur < span_end:
            win_end = min(span_end, cur + _CHUNK_MAX_LINES)
            snippet_lines = lines[cur:win_end]
            snippet = "\n".join(snippet_lines).strip("\n")
            if snippet.strip():
                path_sym_tokens = frozenset(split_code_tokens(f"{rel_path} {symbol}"))
                chunk_tokens = split_code_tokens(f"{rel_path} {symbol}\n{snippet}")
                if chunk_tokens:
                    tf = dict(Counter(chunk_tokens))
                    chunks.append(
                        CodeChunk(
                            path=rel_path,
                            start_line=cur + 1,
                            end_line=win_end,
                            symbol=symbol,
                            tf=tf,
                            length=len(chunk_tokens),
                            path_symbol_tokens=path_sym_tokens,
                            is_test=is_test,
                        )
                    )
            if win_end >= span_end:
                break
            cur = max(cur + 1, win_end - _CHUNK_OVERLAP_LINES)
    return chunks


def _read_snippets_for_hits(root: Path, hits: list[tuple[float, CodeChunk]]) -> list[dict[str, Any]]:
    """Read source line windows lazily from disk only for top-K winning hits."""
    file_lines_cache: dict[str, list[str]] = {}
    resolved_root = root.resolve()
    rendered: list[dict[str, Any]] = []
    for score, chunk in hits:
        lines = file_lines_cache.get(chunk.path)
        if lines is None:
            full = resolved_root / chunk.path
            try:
                if full.is_symlink() or not full.resolve().is_relative_to(resolved_root):
                    lines = []
                else:
                    lines = full.read_text(encoding="utf-8", errors="ignore").splitlines()
            except OSError:
                lines = []
            file_lines_cache[chunk.path] = lines
        start_idx = max(0, chunk.start_line - 1)
        end_idx = max(start_idx, min(len(lines), chunk.end_line))
        snippet = "\n".join(lines[start_idx:end_idx]).strip("\n")
        rendered.append(
            {
                "path": chunk.path,
                "start_line": chunk.start_line,
                "end_line": chunk.end_line,
                "symbol": chunk.symbol,
                "score": round(score, 4),
                "snippet": snippet,
            }
        )
    return rendered


class _WorkspaceSemanticIndex:
    def __init__(self, root: Path, *, refresh_ttl_seconds: float = _REFRESH_TTL_SECONDS) -> None:
        self.root = root.resolve()
        self.lock = threading.Lock()
        self._refresh_ttl_seconds = max(0.0, float(refresh_ttl_seconds))
        self._last_refresh_monotonic: float = 0.0
        self._last_access_monotonic: float = time.monotonic()
        self._has_indexed: bool = False
        self._dirty_files: set[str] = set()
        self._full_refresh_requested: bool = True

        self.file_stats: dict[str, tuple[int, int]] = {}
        self.file_chunk_ids: dict[str, list[int]] = {}
        self.chunks_by_id: dict[int, CodeChunk] = {}
        self.postings: dict[str, set[int]] = {}
        self._next_chunk_id: int = 1
        self._total_chunk_length: int = 0
        self._corpus_version: int = 0
        self._norm_cache_version: int = -1
        self._norm_cache: dict[int, float] = {}

    @property
    def chunk_count(self) -> int:
        return len(self.chunks_by_id)

    def _sanitize_rel_path(self, rel_path: str) -> str | None:
        raw = str(rel_path or "").strip().replace("\\", "/")
        if not raw or "\x00" in raw or raw.startswith("/") or (len(raw) >= 2 and raw[1] == ":"):
            return None
        parts = [seg for seg in raw.split("/") if seg not in {"", "."}]
        if not parts or any(seg == ".." for seg in parts):
            return None
        cursor = self.root
        for part in parts:
            cursor = cursor / part
            if cursor.is_symlink():
                return None
        try:
            resolved = cursor.resolve()
        except OSError:
            return None
        if resolved == self.root or not resolved.is_relative_to(self.root):
            return None
        return "/".join(parts)

    def mark_dirty(self, rel_path: str | None = None) -> None:
        with self.lock:
            if rel_path is not None:
                clean = self._sanitize_rel_path(rel_path)
                if clean:
                    self._dirty_files.add(clean)
                return
            self._full_refresh_requested = True

    def _remove_file_unlocked(self, rel: str) -> None:
        self.file_stats.pop(rel, None)
        old_ids = self.file_chunk_ids.pop(rel, None)
        if not old_ids:
            return
        for cid in old_ids:
            chunk = self.chunks_by_id.pop(cid, None)
            if chunk is None:
                continue
            self._total_chunk_length = max(0, self._total_chunk_length - chunk.length)
            self._norm_cache.pop(cid, None)
            for tok in chunk.tf:
                posting = self.postings.get(tok)
                if posting is not None:
                    posting.discard(cid)
                    if not posting:
                        del self.postings[tok]

    def _add_file_unlocked(self, rel: str, sig: tuple[int, int], chunks: list[CodeChunk]) -> None:
        remaining_budget = max(0, _MAX_CHUNKS_PER_WORKSPACE - len(self.chunks_by_id))
        if remaining_budget <= 0:
            return
        bounded_chunks = chunks[:remaining_budget]
        self.file_stats[rel] = sig
        ids: list[int] = []
        for chunk in bounded_chunks:
            cid = self._next_chunk_id
            self._next_chunk_id += 1
            self.chunks_by_id[cid] = chunk
            ids.append(cid)
            self._total_chunk_length += chunk.length
            for tok in chunk.tf:
                posting = self.postings.get(tok)
                if posting is None:
                    self.postings[tok] = {cid}
                else:
                    posting.add(cid)
        self.file_chunk_ids[rel] = ids

    def _refresh_single_file_unlocked(self, rel: str) -> bool:
        safe_rel = self._sanitize_rel_path(rel)
        if safe_rel is None:
            if rel in self.file_stats:
                self._remove_file_unlocked(rel)
                return True
            return False
        rel = safe_rel
        full = self.root / rel
        if full.suffix.lower() not in _SOURCE_EXTENSIONS or full.is_symlink():
            if rel in self.file_stats:
                self._remove_file_unlocked(rel)
                return True
            return False
        try:
            resolved = full.resolve()
            if not resolved.is_relative_to(self.root):
                if rel in self.file_stats:
                    self._remove_file_unlocked(rel)
                    return True
                return False
            st = full.stat()
        except OSError:
            if rel in self.file_stats:
                self._remove_file_unlocked(rel)
                return True
            return False
        if st.st_size == 0 or st.st_size > _MAX_FILE_BYTES:
            if rel in self.file_stats:
                self._remove_file_unlocked(rel)
                return True
            return False
        sig = (st.st_mtime_ns, st.st_size)
        if self.file_stats.get(rel) == sig:
            return False
        try:
            source = full.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            return False
        self._remove_file_unlocked(rel)
        self._add_file_unlocked(rel, sig, _chunk_source_file(rel, source))
        return True

    def refresh(self, *, force: bool = False) -> bool:
        """Incrementally update only added/changed/removed files with TTL debounce."""
        now = time.monotonic()
        if (
            not force
            and self._has_indexed
            and not self._full_refresh_requested
            and (now - self._last_refresh_monotonic) < self._refresh_ttl_seconds
        ):
            if not self._dirty_files:
                return False
            dirty = list(self._dirty_files)
            self._dirty_files.clear()
            changed = False
            for rel in dirty:
                if self._refresh_single_file_unlocked(rel):
                    changed = True
            if changed:
                self._corpus_version += 1
            return changed

        self._dirty_files.clear()
        self._full_refresh_requested = False

        discovered: dict[str, tuple[int, int]] = {}
        paths_scanned = 0
        for dirpath, dirnames, filenames in os.walk(self.root):
            dirnames[:] = sorted(
                d for d in dirnames if d not in _IGNORED_DIRS and not d.startswith(".git")
            )
            for filename in sorted(filenames):
                full = Path(dirpath) / filename
                if full.suffix.lower() not in _SOURCE_EXTENSIONS:
                    continue
                if full.is_symlink():
                    continue
                paths_scanned += 1
                if paths_scanned > _MAX_INDEX_FILES:
                    break
                try:
                    st = full.stat()
                except OSError:
                    continue
                if st.st_size == 0 or st.st_size > _MAX_FILE_BYTES:
                    continue
                rel = full.relative_to(self.root).as_posix()
                discovered[rel] = (st.st_mtime_ns, st.st_size)
            if paths_scanned > _MAX_INDEX_FILES:
                break

        changed = False
        removed = set(self.file_stats) - set(discovered)
        for rel in removed:
            self._remove_file_unlocked(rel)
            changed = True

        for rel, sig in discovered.items():
            if self.file_stats.get(rel) == sig:
                continue
            try:
                source = (self.root / rel).read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            self._remove_file_unlocked(rel)
            self._add_file_unlocked(rel, sig, _chunk_source_file(rel, source))
            changed = True

        self._has_indexed = True
        self._last_refresh_monotonic = time.monotonic()
        if changed:
            self._corpus_version += 1
        return changed

    def _chunk_norm_unlocked(self, cid: int, chunk: CodeChunk, n_docs: int) -> float:
        if self._norm_cache_version != self._corpus_version:
            self._norm_cache.clear()
            self._norm_cache_version = self._corpus_version
        cached = self._norm_cache.get(cid)
        if cached is not None:
            return cached
        sq = 0.0
        postings = self.postings
        for tok, cnt in chunk.tf.items():
            posting = postings.get(tok)
            df_tok = len(posting) if posting is not None else 0
            idf = math.log((n_docs + 1.0) / (df_tok + 1.0)) + 1.0
            w = (1.0 + math.log(cnt)) * idf
            sq += w * w
        norm = math.sqrt(sq) or 1.0
        if len(self._norm_cache) >= _MAX_NORM_CACHE_ENTRIES:
            self._norm_cache.clear()
        self._norm_cache[cid] = norm
        return norm

    def search(self, query: str, *, limit: int = 8, force_refresh: bool = False) -> dict[str, Any]:
        query_tokens = split_code_tokens(query)
        with self.lock:
            self._last_access_monotonic = time.monotonic()
            self.refresh(force=force_refresh)
            n_docs = len(self.chunks_by_id)
            file_count = len(self.file_chunk_ids)
            if not query_tokens or n_docs == 0:
                return {
                    "query": query,
                    "indexed_files": file_count,
                    "indexed_chunks": n_docs,
                    "hits": [],
                }

            avg_dl = (self._total_chunk_length / n_docs) if n_docs else 1.0
            q_tf = Counter(query_tokens)
            q_weights: dict[str, float] = {}
            q_doc_freqs: dict[str, int] = {}
            q_norm_sq = 0.0
            candidate_ids: set[int] = set()
            for tok, cnt in q_tf.items():
                posting = self.postings.get(tok)
                if not posting:
                    continue
                doc_freq = len(posting)
                q_doc_freqs[tok] = doc_freq
                idf = math.log((n_docs + 1.0) / (doc_freq + 1.0)) + 1.0
                w = (1.0 + math.log(cnt)) * idf
                q_weights[tok] = w
                q_norm_sq += w * w
                candidate_ids.update(posting)

            if not candidate_ids:
                return {
                    "query": query,
                    "indexed_files": file_count,
                    "indexed_chunks": n_docs,
                    "hits": [],
                }

            q_norm = math.sqrt(q_norm_sq) or 1.0
            all_unique_q_len = max(1, len(set(query_tokens)))
            unique_q = set(q_doc_freqs)
            k1 = 1.5
            b = 0.75
            scored: list[tuple[float, CodeChunk]] = []
            for cid in candidate_ids:
                chunk = self.chunks_by_id.get(cid)
                if chunk is None:
                    continue
                overlap = unique_q.intersection(chunk.tf)
                if not overlap:
                    continue
                bm25 = 0.0
                dot = 0.0
                dl_norm = 1.0 - b + b * (chunk.length / avg_dl)
                for tok in overlap:
                    cnt = chunk.tf[tok]
                    doc_freq = q_doc_freqs[tok]
                    bm25_idf = math.log((n_docs - doc_freq + 0.5) / (doc_freq + 0.5) + 1.0)
                    bm25 += bm25_idf * ((cnt * (k1 + 1.0)) / (cnt + k1 * dl_norm))
                    tf_idf_idf = math.log((n_docs + 1.0) / (doc_freq + 1.0)) + 1.0
                    d_w = (1.0 + math.log(cnt)) * tf_idf_idf
                    dot += d_w * q_weights[tok]
                norm = self._chunk_norm_unlocked(cid, chunk, n_docs)
                cosine = dot / (q_norm * norm)
                path_sym_hits = len(unique_q.intersection(chunk.path_symbol_tokens))
                path_boost = (path_sym_hits / all_unique_q_len) * 1.5
                score = bm25 + cosine * 3.0 + path_boost
                if chunk.is_test:
                    score *= 0.78
                scored.append((score, chunk))

        scored.sort(key=lambda item: (-item[0], item[1].path, item[1].start_line))
        top_k = scored[: max(1, min(limit, 20))]
        top_hits = _read_snippets_for_hits(self.root, top_k)
        return {
            "query": query,
            "indexed_files": file_count,
            "indexed_chunks": n_docs,
            "hits": top_hits,
        }


_INDEX_LOCK = threading.Lock()
_INDEXES: OrderedDict[str, _WorkspaceSemanticIndex] = OrderedDict()


def _evict_indexes_unlocked(*, protect_key: str | None = None) -> None:
    now = time.monotonic()
    stale = [
        key
        for key, idx in _INDEXES.items()
        if key != protect_key and (now - idx._last_access_monotonic) >= _IDLE_EVICT_SECONDS
    ]
    for key in stale:
        _INDEXES.pop(key, None)

    while len(_INDEXES) > _MAX_CACHED_WORKSPACES:
        oldest_key = next((k for k in _INDEXES if k != protect_key), None)
        if oldest_key is None:
            break
        _INDEXES.pop(oldest_key, None)

    total_chunks = sum(idx.chunk_count for idx in _INDEXES.values())
    while total_chunks > _MAX_GLOBAL_CHUNKS and len(_INDEXES) > 1:
        oldest_key = next((k for k in _INDEXES if k != protect_key), None)
        if oldest_key is None:
            break
        removed = _INDEXES.pop(oldest_key, None)
        if removed is not None:
            total_chunks -= removed.chunk_count


def invalidate_workspace_semantic_index(workspace_root: Path, rel_path: str | None = None) -> None:
    """Mark a cached workspace semantic index (or one file within it) dirty."""
    key = str(Path(workspace_root).resolve())
    with _INDEX_LOCK:
        index = _INDEXES.get(key)
    if index is not None:
        index.mark_dirty(rel_path)


def clear_semantic_indexes() -> None:
    """Drop all cached workspace semantic indexes to release heap memory."""
    with _INDEX_LOCK:
        _INDEXES.clear()


def search_workspace_semantic(
    workspace_root: Path,
    query: str,
    *,
    limit: int = 8,
    force_refresh: bool = False,
) -> dict[str, Any]:
    """Search a local workspace using incremental inverted-index BM25 + TF-IDF scoring."""
    resolved = workspace_root.resolve()
    key = str(resolved)
    with _INDEX_LOCK:
        index = _INDEXES.get(key)
        if index is None:
            index = _WorkspaceSemanticIndex(resolved)
            _INDEXES[key] = index
        else:
            _INDEXES.move_to_end(key)
        _evict_indexes_unlocked(protect_key=key)
    result = index.search(query, limit=limit, force_refresh=force_refresh)
    with _INDEX_LOCK:
        _evict_indexes_unlocked(protect_key=key)
    return result
