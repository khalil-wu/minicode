"""Safe marketplace/source materialization shared by plugin lifecycle APIs.

The three reference runtimes keep two states separate:

* a declared marketplace/source (durable metadata), and
* a staged, validated materialization (the only thing the loader may read).

This module ports that boundary without running package install scripts.  Git
sources are cloned with a non-interactive, depth-limited checkout; archives
are extracted with strict path checks; npm sources use ``npm pack
--ignore-scripts`` and are treated as tar archives.  Every replacement is
staged below the caller-owned root and activated with one atomic rename.
"""

from __future__ import annotations

import hashlib
import inspect
import ipaddress
import json
import os
import shutil
import socket
import stat
import subprocess
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request
import zipfile
from contextlib import nullcontext
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, ContextManager, Mapping
from uuid import uuid4

from backend.atomic_io import atomic_write_text
from backend.workspace.path_filters import is_windows_reserved_path

from .identity import is_valid_identifier


class MaterializationError(ValueError):
    """A source could not be parsed, fetched, or safely activated."""


MAX_MARKETPLACE_ARCHIVE_BYTES = 50 * 1024 * 1024
MAX_MATERIALIZED_BYTES = 200 * 1024 * 1024
MAX_MATERIALIZED_FILES = 100_000
_GIT_SAFE_BARE_REPOSITORY_CONFIG = "safe.bareRepository=explicit"
_GIT_SSH_COMMAND_CONFIG = "core.sshCommand=ssh -o BatchMode=yes -o StrictHostKeyChecking=yes"
_PROXY_DNS_NETWORKS = (ipaddress.ip_network("198.18.0.0/15"), ipaddress.ip_network("2001:2::/48"))


class _MarketplaceRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Apply the same remote-host policy before every redirect connection."""

    def redirect_request(  # type: ignore[no-untyped-def]
        self,
        req,
        fp,
        code,
        msg,
        headers,
        newurl,
    ):
        previous_url = str(getattr(req, "full_url", "") or "")
        resolved_url = urllib.parse.urljoin(previous_url, str(newurl))
        previous_scheme = urllib.parse.urlparse(previous_url).scheme.casefold()
        next_scheme = urllib.parse.urlparse(resolved_url).scheme.casefold()
        if previous_scheme == "https" and next_scheme != "https":
            raise MaterializationError("marketplace download refused an HTTPS downgrade redirect")
        _validate_remote_url(resolved_url, resolve_host=True)
        return super().redirect_request(req, fp, code, msg, headers, resolved_url)


@dataclass(frozen=True)
class MarketplaceSource:
    kind: str
    locator: str
    ref: str = ""
    subpath: str = ""
    sha: str = ""
    sparse_paths: tuple[str, ...] = ()
    registry: str = ""

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"source": self.kind}
        if self.kind in {"directory", "file"}:
            payload["path"] = self.locator
        elif self.kind in {"github"}:
            payload["repo"] = self.locator
        elif self.kind == "npm":
            payload["package"] = self.locator
            if self.registry:
                payload["registry"] = self.registry
        else:
            payload["url"] = self.locator
        if self.ref:
            payload["ref"] = self.ref
        if self.subpath:
            payload["path"] = self.subpath
        if self.sha:
            payload["sha"] = self.sha
        if self.sparse_paths:
            payload["sparse_paths"] = list(self.sparse_paths)
        return payload


@dataclass(frozen=True)
class MaterializedSource:
    path: Path
    source: MarketplaceSource
    resolved_ref: str = ""
    resolved_sha: str = ""
    reused_local: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "path": str(self.path),
            "source": self.source.to_dict(),
            "resolved_ref": self.resolved_ref,
            "resolved_sha": self.resolved_sha,
            "reused_local": self.reused_local,
        }


CommandRunner = Callable[..., subprocess.CompletedProcess[str]]


def parse_marketplace_source(
    source: str | Mapping[str, Any],
    *,
    base_dir: Path | None = None,
) -> MarketplaceSource:
    """Parse MiniCode marketplace source descriptors deterministically."""

    if isinstance(source, Mapping):
        kind = str(source.get("source") or source.get("source_type") or "").strip().lower()
        if kind in {"local", "directory"}:
            raw_path = str(source.get("path") or "").strip()
            if not raw_path:
                raise MaterializationError("directory marketplace source requires path")
            path = Path(raw_path).expanduser()
            if base_dir is not None and not path.is_absolute():
                path = Path(base_dir) / path
            return MarketplaceSource("directory", str(path.resolve()), ref=str(source.get("ref") or ""))
        if kind == "file":
            raw_path = str(source.get("path") or "").strip()
            if not raw_path:
                raise MaterializationError("file marketplace source requires path")
            path = Path(raw_path).expanduser()
            if base_dir is not None and not path.is_absolute():
                path = Path(base_dir) / path
            return MarketplaceSource("file", str(path.resolve()))
        if kind in {"github", "git", "git-subdir"}:
            locator = str(source.get("repo") or source.get("url") or "").strip()
            if not locator:
                raise MaterializationError(f"{kind} marketplace source requires repo/url")
            _validate_untrusted_component(locator, "git locator")
            ref = str(source.get("ref") or source.get("ref_name") or "").strip()
            if ref:
                _validate_untrusted_component(ref, "git ref")
            if kind == "github" and "/" in locator and not locator.startswith(("http://", "https://", "git@", "ssh://")):
                locator = f"https://github.com/{locator.rstrip('/')}.git"
            return MarketplaceSource(
                "git",
                _normalize_git_url(locator),
                ref=ref,
                subpath=str(source.get("path") or "").strip(),
                sha=str(source.get("sha") or "").strip(),
                sparse_paths=tuple(source.get("sparse_paths") or ()),
            )
        if kind in {"url", "http", "https"}:
            locator = str(source.get("url") or "").strip()
            if not locator:
                raise MaterializationError("url marketplace source requires url")
            ref = str(source.get("ref") or source.get("ref_name") or "").strip()
            _validate_untrusted_component(locator, "remote locator")
            if ref:
                _validate_untrusted_component(ref, "git ref")
            if _looks_like_archive(locator):
                return MarketplaceSource("url", locator, ref=ref)
            return MarketplaceSource(
                "git",
                _normalize_git_url(locator),
                ref=ref,
                subpath=str(source.get("path") or "").strip(),
                sha=str(source.get("sha") or "").strip(),
                sparse_paths=tuple(source.get("sparse_paths") or ()),
            )
        if kind == "npm":
            package = str(source.get("package") or source.get("name") or "").strip()
            if not package:
                raise MaterializationError("npm marketplace source requires package")
            _validate_untrusted_component(package, "npm package")
            ref = str(source.get("version") or source.get("ref") or "").strip()
            if ref:
                _validate_untrusted_component(ref, "npm version")
            registry = str(source.get("registry") or "").strip()
            if registry:
                _validate_untrusted_component(registry, "npm registry")
            return MarketplaceSource("npm", package, ref=ref, registry=registry)
        raise MaterializationError(f"unsupported marketplace source type: {kind or '<missing>'}")

    raw = str(source or "").strip()
    if not raw:
        raise MaterializationError("marketplace source must not be empty")
    if _looks_like_local_path(raw):
        path = Path(raw).expanduser()
        if base_dir is not None and not path.is_absolute():
            path = Path(base_dir) / path
        resolved = path.resolve()
        return MarketplaceSource("directory" if resolved.is_dir() else "file", str(resolved))
    if raw.startswith("npm:"):
        package = raw[4:].strip()
        _validate_untrusted_component(package, "npm package")
        return MarketplaceSource("npm", package)
    base, ref = _split_ref(raw)
    if _looks_like_github_shorthand(base):
        return MarketplaceSource("git", f"https://github.com/{base}.git", ref=ref or "")
    if raw.startswith(("git@", "ssh://")):
        _validate_untrusted_component(base, "git locator")
        if ref:
            _validate_untrusted_component(ref, "git ref")
        return MarketplaceSource("git", base, ref=ref or "")
    if raw.startswith(("http://", "https://")):
        # Archive URLs are downloaded/extracted; other HTTP(S) URLs follow
        # MiniCode's git marketplace convention.
        if _looks_like_archive(base):
            return MarketplaceSource("url", base, ref=ref or "")
        _validate_untrusted_component(base, "git locator")
        if ref:
            _validate_untrusted_component(ref, "git ref")
        return MarketplaceSource("git", _normalize_git_url(base), ref=ref or "")
    # Treat a bare npm package as npm only when it has package-like syntax;
    # otherwise fail closed instead of guessing a shell command.
    if _looks_like_npm_package(raw):
        _validate_untrusted_component(raw, "npm package")
        return MarketplaceSource("npm", raw)
    raise MaterializationError("invalid marketplace source format")


def materialize_source(
    source: MarketplaceSource | str | Mapping[str, Any],
    destination: Path,
    *,
    source_base: Path | None = None,
    command_runner: CommandRunner | None = None,
    urlopen: Callable[..., Any] | None = None,
    timeout_seconds: float = 30.0,
    overwrite: bool = True,
    copy_local_directory: bool = False,
    validate: Callable[[Path], None] | None = None,
    validate_staged_copy: Callable[[Path], None] | None = None,
    after_activate: Callable[[MaterializedSource], None] | None = None,
    activation_scope: Callable[[], ContextManager[None]] | None = None,
    reference_git_dir: Path | None = None,
    reference_revision: str = "",
) -> MaterializedSource:
    """Stage, validate, activate, and commit one source transactionally.

    ``validate`` runs against the isolated staged root before ``destination``
    changes. ``validate_staged_copy`` can recheck the final copied bytes before
    writing provenance or moving the destination. ``after_activate`` runs while
    the previous destination is still recoverable and can roll activation back.
    ``activation_scope`` surrounds recovery and publication, not the fetch or
    validation, so a registry can recheck its owner without locking network IO.
    Local directory sources are caller-owned, so they are validated and
    committed in place without copying them into the materialization cache.
    """

    parsed = source if isinstance(source, MarketplaceSource) else parse_marketplace_source(source, base_dir=source_base)
    destination = Path(destination).expanduser().absolute()
    destination.parent.mkdir(parents=True, exist_ok=True)
    _assert_safe_destination(destination)
    def scope():
        return activation_scope() if activation_scope is not None else nullcontext()

    with scope():
        recover_materialization_artifacts(destination)

    def publish(root: Path) -> MaterializedSource:
        with scope():
            if parsed.kind == "directory" and not copy_local_directory:
                result = MaterializedSource(root, parsed, reused_local=True)
                if after_activate is not None:
                    after_activate(result)
                return result
            return _activate(root, destination, parsed, overwrite=overwrite,
                             validate_staged_copy=validate_staged_copy, after_activate=after_activate)

    if parsed.kind == "directory":
        path = Path(parsed.locator).expanduser().resolve()
        if not path.is_dir():
            raise MaterializationError(f"local marketplace directory does not exist: {path}")
        if copy_local_directory:
            path = _assert_materialized_root(path)
        if validate is not None:
            validate(path)
        return publish(path)
    if parsed.kind == "file":
        path = Path(parsed.locator).expanduser().resolve()
        if not path.is_file():
            raise MaterializationError(f"local marketplace archive does not exist: {path}")
        _assert_archive_file_size(path)
        staged = _stage_dir(destination.parent)
        try:
            _extract_archive(path, staged)
            root = _assert_materialized_root(_normalize_extracted_root(staged))
            if validate is not None:
                validate(root)
            return publish(root)
        finally:
            if staged.exists():
                shutil.rmtree(staged, ignore_errors=True)

    staged = _stage_dir(destination.parent)
    try:
        if parsed.kind == "git":
            proxy_runner = _git_proxy_runner(parsed.locator) if command_runner is None else None
            _validate_git_locator(parsed.locator, resolve_host=command_runner is None, proxy_dns=proxy_runner is not None)
            _clone_git(
                parsed,
                staged,
                command_runner=command_runner or proxy_runner,
                timeout_seconds=timeout_seconds,
                reference_git_dir=reference_git_dir,
                reference_revision=reference_revision,
            )
            root = staged
            if parsed.subpath:
                normalized_subpath = parsed.subpath.replace("\\", "/")
                relative_subpath = (
                    Path()
                    if all(part in {"", "."} for part in normalized_subpath.split("/"))
                    else _safe_archive_member(parsed.subpath)
                )
                root = (staged / relative_subpath).resolve()
                try:
                    root.relative_to(staged.resolve())
                except ValueError as exc:
                    raise MaterializationError("git source subpath escapes repository") from exc
                if not root.is_dir():
                    raise MaterializationError(f"git source subpath does not exist: {parsed.subpath}")
        elif parsed.kind == "url":
            _validate_remote_url(parsed.locator, resolve_host=urlopen is None)
            archive = staged / "download"
            _download(parsed.locator, archive, urlopen=urlopen, timeout_seconds=timeout_seconds)
            _extract_archive(archive, staged / "extract")
            root = _normalize_extracted_root(staged / "extract")
        elif parsed.kind == "npm":
            _pack_npm(parsed, staged, command_runner=command_runner, timeout_seconds=timeout_seconds)
            root = staged / "extract" / "package"
        else:  # pragma: no cover - parser exhaustiveness guard
            raise MaterializationError(f"unsupported source kind: {parsed.kind}")
        root = _assert_materialized_root(root)
        if validate is not None:
            validate(root)
        return publish(root)
    finally:
        if staged.exists():
            shutil.rmtree(staged, ignore_errors=True)


def _activate(
    source_root: Path,
    destination: Path,
    source: MarketplaceSource,
    *,
    overwrite: bool,
    validate_staged_copy: Callable[[Path], None] | None = None,
    after_activate: Callable[[MaterializedSource], None] | None = None,
) -> MaterializedSource:
    if destination.exists() and not overwrite:
        raise MaterializationError(f"destination already exists: {destination}")
    staged_copy = destination.parent / f".{destination.name}.{uuid4().hex}.activate"
    backup = destination.parent / f".{destination.name}.{uuid4().hex}.backup"
    activated = False
    try:
        shutil.copytree(source_root, staged_copy, symlinks=False)
        sha = _git_head(staged_copy) if (staged_copy / ".git").is_dir() else ""
        result = MaterializedSource(destination, source, resolved_ref=source.ref, resolved_sha=sha)
        if validate_staged_copy is not None:
            validate_staged_copy(staged_copy)
        # MiniCode writes activation metadata into the staged tree so readers can
        # never observe a new root without matching provenance.
        _write_provenance(staged_copy, result)
        if destination.exists():
            if not overwrite:
                raise MaterializationError(f"destination already exists: {destination}")
            destination.replace(backup)
        staged_copy.replace(destination)
        activated = True
        if after_activate is not None:
            after_activate(result)
        if backup.exists():
            shutil.rmtree(backup, ignore_errors=True)
        return result
    except BaseException as exc:
        rollback_error: BaseException | None = None
        if activated and destination.exists():
            try:
                shutil.rmtree(destination)
            except Exception as rollback_exc:  # pragma: no cover - platform/filesystem failure
                rollback_error = rollback_exc
                # If partial deletion left destination present, move it aside so
                # backup can still be atomically restored into place.
                if destination.exists() and backup.exists():
                    failed_aside = destination.parent / f".{destination.name}.{uuid4().hex}.failed"
                    try:
                        destination.replace(failed_aside)
                    except Exception:
                        pass
        if staged_copy.exists():
            shutil.rmtree(staged_copy, ignore_errors=True)
        if backup.exists() and not destination.exists():
            try:
                backup.replace(destination)
            except Exception as rollback_exc:  # pragma: no cover - platform/filesystem failure
                rollback_error = rollback_error or rollback_exc
        if rollback_error is not None and not isinstance(exc, (KeyboardInterrupt, SystemExit)):
            raise MaterializationError(
                f"{exc}; failed to restore previous materialization at {destination}: {rollback_error}"
            ) from exc
        raise


def materialized_tree_revision(root: Path) -> str:
    """Compare whole, validated bundles, including local scripts and empty directories."""
    paths: list[tuple[Path, int]] = []
    resolved = _assert_materialized_root(root, collect=paths)
    digest = hashlib.sha256()
    for path, mode in sorted(paths):
        digest.update(os.fsencode(path.relative_to(resolved).as_posix()) + b"\0")
        digest.update(mode.to_bytes(4, "big"))
        if stat.S_ISREG(mode):
            with path.open("rb") as stream:
                digest.update(hashlib.file_digest(stream, "sha256").digest())
    return digest.hexdigest()


def _assert_materialized_root(root: Path, *, collect: list[tuple[Path, int]] | None = None) -> Path:
    if root.is_symlink():
        raise MaterializationError("materialized source root is a symbolic link")
    resolved = root.resolve()
    if not resolved.is_dir():
        raise MaterializationError(f"materialized source root does not exist: {resolved}")
    total_entries = 0
    total_bytes = 0
    pending = [resolved]
    while pending:
        directory = pending.pop()
        try:
            entries = os.scandir(directory)
        except OSError as exc:
            raise MaterializationError(f"unable to inspect materialized source: {directory}: {exc}") from exc
        with entries:
            for entry in entries:
                total_entries += 1
                if total_entries > MAX_MATERIALIZED_FILES:
                    raise MaterializationError(
                        f"materialized source exceeds the {MAX_MATERIALIZED_FILES} entry limit"
                    )
                relative = Path(entry.path).relative_to(resolved)
                if is_windows_reserved_path(relative):
                    raise MaterializationError(f"materialized source contains a reserved path: {relative}")
                try:
                    metadata = entry.stat(follow_symlinks=False)
                except OSError as exc:
                    raise MaterializationError(f"unable to inspect materialized source entry: {relative}: {exc}") from exc
                if entry.is_symlink():
                    raise MaterializationError(f"materialized source contains a symbolic link: {relative}")
                file_attributes = int(getattr(metadata, "st_file_attributes", 0) or 0)
                reparse_flag = int(getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0) or 0)
                if reparse_flag and file_attributes & reparse_flag:
                    raise MaterializationError(f"materialized source contains a reparse point: {relative}")
                if collect is not None:
                    collect.append((Path(entry.path), metadata.st_mode))
                if stat.S_ISDIR(metadata.st_mode):
                    pending.append(Path(entry.path))
                    continue
                if not stat.S_ISREG(metadata.st_mode):
                    raise MaterializationError(f"materialized source contains a special entry: {relative}")
                total_bytes += max(0, int(metadata.st_size))
                if total_bytes > MAX_MATERIALIZED_BYTES:
                    raise MaterializationError(
                        f"materialized source exceeds the {MAX_MATERIALIZED_BYTES} byte limit"
                    )
    return resolved


def _parse_git_release(stdout: str) -> tuple[int, int, int] | None:
    """Extract (major, minor, patch) from `git --version` (1:1 with marketplace_upgrade/git.rs:67-87)."""
    text = str(stdout or "").strip()
    if not text.startswith("git version "):
        return None
    token = text[len("git version "):].split()[0] if text[len("git version "):].split() else ""
    parts = token.split(".", 2)
    if len(parts) != 3:
        return None
    major_s, minor_s, patch_raw = parts
    if ".windows." in patch_raw:
        patch_s, build_s = patch_raw.split(".windows.", 1)
        if not build_s.isdigit():
            return None
    else:
        patch_s = patch_raw
    if not (major_s.isdigit() and minor_s.isdigit() and patch_s.isdigit()):
        return None
    return (int(major_s), int(minor_s), int(patch_s))


def git_supports_alternate_refs_command(
    *,
    command_runner: CommandRunner | None = None,
    timeout_seconds: float = 30.0,
) -> bool:
    """Git < 2.20 silently ignores core.alternateRefsCommand."""
    runner = command_runner or _default_command_runner
    try:
        proc = runner(_git_args("--version"), timeout=timeout_seconds)
    except Exception:
        return False
    if getattr(proc, "returncode", 1) != 0:
        return False
    version = _parse_git_release(str(getattr(proc, "stdout", "") or ""))
    return version is not None and version >= (2, 20, 0)


def git_remote_revision(
    source: MarketplaceSource,
    *,
    command_runner: CommandRunner | None = None,
    timeout_seconds: float = 30.0,
) -> str:
    """Resolve the remote HEAD/ref SHA via `git ls-remote` (1:1 with marketplace_upgrade/git.rs:11-50)."""
    _validate_untrusted_component(source.locator, "git locator")
    if source.sha:
        _validate_untrusted_component(source.sha, "git revision")
        if _is_full_git_sha(source.sha):
            return source.sha
    if source.ref:
        _validate_untrusted_component(source.ref, "git ref")
        if _is_full_git_sha(source.ref):
            return source.ref

    proxy_runner = _git_proxy_runner(source.locator) if command_runner is None else None
    _validate_git_locator(source.locator, resolve_host=command_runner is None, proxy_dns=proxy_runner is not None)
    runner = command_runner or proxy_runner or _default_command_runner
    ref_arg = source.ref or "HEAD"
    result = _run_command(
        runner,
        _git_args("ls-remote", "--", source.locator, ref_arg),
        timeout_seconds=timeout_seconds,
    )
    stdout = str(getattr(result, "stdout", "") or "")
    first_line = next((line for line in stdout.splitlines() if line.strip()), "")
    if not first_line:
        raise MaterializationError("git ls-remote returned empty output for marketplace source")
    if "\t" not in first_line:
        raise MaterializationError(f"unexpected git ls-remote output for marketplace source: {first_line}")
    revision = first_line.split("\t", 1)[0].strip()
    if not revision:
        raise MaterializationError("git ls-remote returned empty revision for marketplace source")
    return revision


def _clone_git(
    source: MarketplaceSource,
    destination: Path,
    *,
    command_runner: CommandRunner | None,
    timeout_seconds: float,
    reference_git_dir: Path | None = None,
    reference_revision: str = "",
) -> None:
    runner = command_runner or _default_command_runner
    _validate_untrusted_component(source.locator, "git locator")
    if source.ref:
        _validate_untrusted_component(source.ref, "git ref")
    if source.sha:
        _validate_untrusted_component(source.sha, "git revision")
        if not _is_full_git_sha(source.sha):
            raise MaterializationError("git revision must be a full 40-character hexadecimal SHA")
    ref_is_sha = _is_full_git_sha(source.ref)
    if ref_is_sha and source.sha and source.ref.casefold() != source.sha.casefold():
        raise MaterializationError("git ref SHA and pinned revision do not match")
    pinned_sha = source.sha or (source.ref if ref_is_sha else "")
    branch_ref = "" if ref_is_sha else source.ref
    destination.parent.mkdir(parents=True, exist_ok=True)

    def _build_clone_args(*, use_reference: bool) -> list[str]:
        if use_reference and reference_git_dir is not None:
            args = _git_args(
                "-c",
                'core.alternateRefsCommand=echo "$CODEX_MARKETPLACE_HAVE" && :',
                "clone",
                "--no-recurse-submodules",
                "--reference",
                str(reference_git_dir),
                "--dissociate",
                "--no-tags",
            )
        else:
            args = _git_args("clone", "--no-recurse-submodules", "--depth", "1", "--no-tags")
        if source.sparse_paths:
            args.extend(["--filter=blob:none", "--no-checkout"])
        if branch_ref:
            # MiniCode asks clone to resolve the requested branch/tag directly,
            # avoiding a default-branch clone followed by a second network fetch.
            args.extend(["--branch", branch_ref])
        args.extend(["--", source.locator, str(destination)])
        return args

    cloned_with_reference = False
    if (
        reference_git_dir is not None
        and reference_revision
        and Path(reference_git_dir).is_dir()
        and git_supports_alternate_refs_command(command_runner=runner, timeout_seconds=timeout_seconds)
    ):
        try:
            _run_command(
                runner,
                _build_clone_args(use_reference=True),
                timeout_seconds=timeout_seconds,
                extra_env={"CODEX_MARKETPLACE_HAVE": reference_revision},
            )
            cloned_with_reference = True
        except MaterializationError:
            # Fallback to plain clone if the reference store changed or was incompatible
            # (1:1 with marketplace_upgrade/git.rs:122-128).
            if destination.exists():
                shutil.rmtree(destination, ignore_errors=True)

    if not cloned_with_reference:
        _run_command(
            runner,
            _build_clone_args(use_reference=False),
            timeout_seconds=timeout_seconds,
        )
    if source.sparse_paths:
        _run_command(runner, _git_args("-C", str(destination), "sparse-checkout", "set", "--", *source.sparse_paths), timeout_seconds=timeout_seconds)
        _run_command(runner, _git_args("-C", str(destination), "checkout", branch_ref or "HEAD"), timeout_seconds=timeout_seconds)
    actual = _git_head(destination, command_runner=runner, timeout_seconds=timeout_seconds)
    if pinned_sha and not branch_ref and actual.casefold() != pinned_sha.casefold():
        # MiniCode treats a full SHA as an already-resolved remote revision.  A
        # shallow default clone may not contain it, so fetch exactly that
        # revision and detach at FETCH_HEAD without widening repository history.
        _run_command(
            runner,
            _git_args(
                "-C",
                str(destination),
                "fetch",
                "--depth",
                "1",
                "--no-tags",
                "origin",
                pinned_sha,
            ),
            timeout_seconds=timeout_seconds,
        )
        _run_command(
            runner,
            _git_args("-C", str(destination), "checkout", "--detach", "FETCH_HEAD"),
            timeout_seconds=timeout_seconds,
        )
        actual = _git_head(destination, command_runner=runner, timeout_seconds=timeout_seconds)
    if pinned_sha and actual.casefold() != pinned_sha.casefold():
        raise MaterializationError(f"git revision mismatch: expected {pinned_sha}, got {actual or '<unknown>'}")


def _validate_npm_package_metadata(plugin_root: Path, requested_package: str) -> None:
    """Verify extracted npm `package/package.json` matches the requested package name."""
    package_json_path = plugin_root / "package.json"
    try:
        raw = package_json_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise MaterializationError(
            f"failed to read npm plugin package metadata {package_json_path}: {exc}"
        ) from exc
    try:
        metadata = json.loads(raw)
    except (ValueError, json.JSONDecodeError) as exc:
        raise MaterializationError(
            f"failed to parse npm plugin package metadata {package_json_path}: {exc}"
        ) from exc
    found_name = metadata.get("name") if isinstance(metadata, Mapping) else None
    if not isinstance(found_name, str) or not found_name.strip():
        raise MaterializationError(
            f"npm plugin package metadata {package_json_path} is missing a valid package name"
        )
    if found_name != requested_package:
        raise MaterializationError(
            f"npm plugin package name '{found_name}' does not match requested package '{requested_package}'"
        )


def _pack_npm(source: MarketplaceSource, staged: Path, *, command_runner: CommandRunner | None, timeout_seconds: float) -> None:
    runner = command_runner or _default_command_runner
    package_dir = staged / "npm"
    package_dir.mkdir(parents=True, exist_ok=True)
    spec = source.locator + (f"@{source.ref}" if source.ref else "")
    cmd = [
        "npm",
        "pack",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        str(package_dir),
    ]
    if source.registry:
        _validate_untrusted_component(source.registry, "npm registry")
        if command_runner is None:
            _validate_remote_url(source.registry, resolve_host=True)
        cmd.extend(["--registry", source.registry])
    cmd.extend(["--", spec])
    _run_command(
        runner,
        cmd,
        timeout_seconds=timeout_seconds,
    )
    archives = sorted(
        entry
        for entry in package_dir.iterdir()
        if entry.is_file() and entry.suffix == ".tgz"
    )
    if len(archives) != 1:
        raise MaterializationError(
            f"npm pack completed with {len(archives)} package archives; expected exactly one"
        )
    _assert_archive_file_size(archives[0])
    extract_root = staged / "extract"
    _extract_archive(archives[0], extract_root)
    package_root = extract_root / "package"
    if not package_root.is_dir():
        raise MaterializationError(
            f"npm pack completed without creating plugin package directory {package_root}"
        )
    _validate_npm_package_metadata(package_root, source.locator)


def _is_disallowed_remote_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return bool(
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_reserved
        or ip.is_unspecified
        or ip.is_multicast
        or (isinstance(ip, ipaddress.IPv4Address) and ip in ipaddress.IPv4Network("100.64.0.0/10"))
    )


def _build_public_sync_http_transport(*, ssl_context: Any, proxy_url: str | None) -> Any:
    import httpcore
    import httpx

    if proxy_url:
        return httpx.HTTPTransport(verify=ssl_context, proxy=proxy_url)

    class _SyncPublicNetworkBackend(httpcore.SyncBackend):
        def connect_tcp(
            self,
            host: str,
            port: int,
            timeout: float | None = None,
            local_address: str | None = None,
            socket_options: Any = None,
        ) -> Any:
            clean_host = str(host or "").strip().casefold().rstrip(".")
            if (
                not clean_host
                or clean_host in {"localhost", "localhost.localdomain"}
                or clean_host.endswith(".localhost")
                or clean_host.endswith(".local")
            ):
                raise MaterializationError("remote marketplace source resolves to a local host")
            try:
                infos = socket.getaddrinfo(clean_host, port, type=socket.SOCK_STREAM)
            except OSError as exc:
                raise MaterializationError(f"unable to resolve remote marketplace host: {clean_host}") from exc
            verified_ips: list[str] = []
            for info in infos:
                if not info[4]:
                    continue
                addr = str(info[4][0])
                ip = ipaddress.ip_address(addr)
                if _is_disallowed_remote_ip(ip):
                    raise MaterializationError("remote marketplace source resolves to a private address")
                if addr not in verified_ips:
                    verified_ips.append(addr)
            if not verified_ips:
                raise MaterializationError(f"unable to resolve remote marketplace host: {clean_host}")
            # Connect directly to the validated IP (eliminates DNS rebinding TOCTOU).
            last_exc: Exception | None = None
            for ip_addr in verified_ips:
                try:
                    return super().connect_tcp(
                        ip_addr,
                        port,
                        timeout=timeout,
                        local_address=local_address,
                        socket_options=socket_options,
                    )
                except Exception as exc:
                    last_exc = exc
            assert last_exc is not None
            raise last_exc

        def connect_unix_socket(self, path: str, timeout: float | None = None, socket_options: Any = None) -> Any:
            raise MaterializationError("unix sockets are forbidden for remote marketplace downloads")

    class _SyncPublicHTTPTransport(httpx.HTTPTransport):
        def __init__(self) -> None:
            super().__init__(verify=ssl_context)
            self._pool = httpcore.ConnectionPool(
                ssl_context=ssl_context,
                network_backend=_SyncPublicNetworkBackend(),
                http1=True,
                http2=False,
            )

    return _SyncPublicHTTPTransport()


def _download(url: str, destination: Path, *, urlopen: Callable[..., Any] | None, timeout_seconds: float) -> None:
    if urlopen is not None:
        try:
            response = urlopen(url, timeout=timeout_seconds)
            with response:
                final_url_getter = getattr(response, "geturl", None)
                if callable(final_url_getter):
                    final_url = str(final_url_getter() or "").strip()
                    if final_url:
                        _validate_remote_url(final_url, resolve_host=False)
                header_value = response.headers.get("Content-Length") if getattr(response, "headers", None) else None
                if header_value:
                    try:
                        content_length = int(header_value)
                    except ValueError:
                        pass
                    else:
                        if content_length > MAX_MARKETPLACE_ARCHIVE_BYTES:
                            raise MaterializationError(
                                f"marketplace archive exceeds the {MAX_MARKETPLACE_ARCHIVE_BYTES} byte limit"
                            )
                with destination.open("wb") as output:
                    total = 0
                    while True:
                        chunk = response.read(1024 * 1024)
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > MAX_MARKETPLACE_ARCHIVE_BYTES:
                            raise MaterializationError(
                                f"marketplace archive exceeds the {MAX_MARKETPLACE_ARCHIVE_BYTES} byte limit"
                            )
                        output.write(chunk)
        except MaterializationError:
            raise
        except Exception as exc:
            raise MaterializationError(f"failed to download marketplace source: {exc}") from exc
        return

    import httpx
    from backend.application_network import ApplicationNetworkDenied, application_network_policy
    from backend.llm.proxy_policy import provider_proxy_url_for_base_url
    from backend.llm.tls_policy import application_http_ssl_context

    policy = application_network_policy()
    ssl_context = application_http_ssl_context()
    current_url = url
    max_redirects = 5
    try:
        for _hop in range(max_redirects + 1):
            _validate_remote_url(current_url, resolve_host=False)
            permit = policy.acquire(current_url)
            permit.check()
            proxy_url = provider_proxy_url_for_base_url(current_url) or None
            transport = _build_public_sync_http_transport(ssl_context=ssl_context, proxy_url=proxy_url)
            with httpx.Client(
                transport=transport,
                follow_redirects=False,
                trust_env=False,
                timeout=timeout_seconds,
            ) as client:
                with client.stream("GET", current_url) as response:
                    permit.check()
                    if response.status_code in {301, 302, 303, 307, 308}:
                        location = str(response.headers.get("location") or "").strip()
                        if not location:
                            raise MaterializationError("marketplace download redirect missing Location header")
                        next_url = urllib.parse.urljoin(current_url, location)
                        prev_scheme = urllib.parse.urlparse(current_url).scheme.casefold()
                        next_scheme = urllib.parse.urlparse(next_url).scheme.casefold()
                        if prev_scheme == "https" and next_scheme != "https":
                            raise MaterializationError("marketplace download refused an HTTPS downgrade redirect")
                        _validate_remote_url(next_url, resolve_host=False)
                        current_url = next_url
                        continue
                    response.raise_for_status()
                    header_value = response.headers.get("content-length")
                    if header_value:
                        try:
                            content_length = int(header_value)
                        except ValueError:
                            pass
                        else:
                            if content_length > MAX_MARKETPLACE_ARCHIVE_BYTES:
                                raise MaterializationError(
                                    f"marketplace archive exceeds the {MAX_MARKETPLACE_ARCHIVE_BYTES} byte limit"
                                )
                    with destination.open("wb") as output:
                        total = 0
                        for chunk in response.iter_bytes(chunk_size=1024 * 1024):
                            permit.check()
                            if not chunk:
                                continue
                            total += len(chunk)
                            if total > MAX_MARKETPLACE_ARCHIVE_BYTES:
                                raise MaterializationError(
                                    f"marketplace archive exceeds the {MAX_MARKETPLACE_ARCHIVE_BYTES} byte limit"
                                )
                            output.write(chunk)
                    return
        raise MaterializationError("marketplace download exceeded maximum redirects")
    except MaterializationError:
        raise
    except ApplicationNetworkDenied as exc:
        raise MaterializationError(f"failed to download marketplace source: {exc}") from exc
    except Exception as exc:
        raise MaterializationError(f"failed to download marketplace source: {exc}") from exc


def _extract_archive(archive: Path, destination: Path) -> None:
    _assert_archive_file_size(archive)
    destination.mkdir(parents=True, exist_ok=True)
    declared_bytes = 0
    extracted_bytes = 0
    total_entries = 0
    if zipfile.is_zipfile(archive):
        try:
            with zipfile.ZipFile(archive) as handle:
                for info in handle.infolist():
                    total_entries += 1
                    _enforce_archive_entry_limit(total_entries)
                    relative = _safe_archive_member(info.filename)
                    target = destination / relative
                    unix_mode = (int(info.external_attr) >> 16) & 0xFFFF
                    entry_kind = stat.S_IFMT(unix_mode)
                    if info.is_dir():
                        if entry_kind not in {0, stat.S_IFDIR}:
                            raise MaterializationError(f"archive member has inconsistent type: {info.filename}")
                        target.mkdir(parents=True, exist_ok=True)
                        continue
                    if entry_kind not in {0, stat.S_IFREG}:
                        raise MaterializationError(f"archive member is not a regular file: {info.filename}")
                    declared_size = max(0, int(info.file_size))
                    declared_bytes = _checked_archive_total(declared_bytes, declared_size)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with handle.open(info) as source, target.open("wb") as output:
                        copied = _copy_archive_stream(
                            source,
                            output,
                            remaining=MAX_MATERIALIZED_BYTES - extracted_bytes,
                            member_name=info.filename,
                        )
                    if copied != declared_size:
                        raise MaterializationError(
                            f"archive member size mismatch for {info.filename}: declared {declared_size}, wrote {copied}"
                        )
                    extracted_bytes += copied
        except (OSError, RuntimeError, EOFError, zipfile.BadZipFile) as exc:
            raise MaterializationError(f"failed to extract zip marketplace archive: {exc}") from exc
        return
    try:
        with tarfile.open(archive, mode="r:*") as handle:
            for member in handle:
                total_entries += 1
                _enforce_archive_entry_limit(total_entries)
                relative = _safe_archive_member(member.name)
                target = destination / relative
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                if not member.isfile():
                    raise MaterializationError(f"archive member is not a regular file: {member.name}")
                declared_size = max(0, int(member.size))
                declared_bytes = _checked_archive_total(declared_bytes, declared_size)
                target.parent.mkdir(parents=True, exist_ok=True)
                stream = handle.extractfile(member)
                if stream is None:
                    raise MaterializationError(f"unable to read archive member: {member.name}")
                with stream, target.open("wb") as output:
                    copied = _copy_archive_stream(
                        stream,
                        output,
                        remaining=MAX_MATERIALIZED_BYTES - extracted_bytes,
                        member_name=member.name,
                    )
                if copied != declared_size:
                    raise MaterializationError(
                        f"archive member size mismatch for {member.name}: declared {declared_size}, wrote {copied}"
                    )
                extracted_bytes += copied
    except (OSError, EOFError, tarfile.TarError) as exc:
        raise MaterializationError("source is not a supported zip/tar archive") from exc


def _assert_archive_file_size(archive: Path) -> None:
    try:
        size = archive.stat().st_size
    except OSError as exc:
        raise MaterializationError(f"unable to inspect marketplace archive: {archive}: {exc}") from exc
    if size > MAX_MARKETPLACE_ARCHIVE_BYTES:
        raise MaterializationError(
            f"marketplace archive exceeds the {MAX_MARKETPLACE_ARCHIVE_BYTES} byte limit"
        )


def _enforce_archive_entry_limit(total_entries: int) -> None:
    if total_entries > MAX_MATERIALIZED_FILES:
        raise MaterializationError(
            f"marketplace archive exceeds the {MAX_MATERIALIZED_FILES} entry limit"
        )


def _checked_archive_total(current: int, entry_size: int) -> int:
    next_total = current + entry_size
    if next_total > MAX_MATERIALIZED_BYTES:
        raise MaterializationError(
            f"marketplace archive expands beyond the {MAX_MATERIALIZED_BYTES} byte limit"
        )
    return next_total


def _copy_archive_stream(source: Any, output: Any, *, remaining: int, member_name: str) -> int:
    copied = 0
    while True:
        chunk = source.read(1024 * 1024)
        if not chunk:
            return copied
        next_total = copied + len(chunk)
        if next_total > remaining:
            raise MaterializationError(
                f"archive member {member_name} expands beyond the {MAX_MATERIALIZED_BYTES} byte limit"
            )
        output.write(chunk)
        copied = next_total


def _normalize_extracted_root(root: Path) -> Path:
    root = root.resolve()
    children = [path for path in root.iterdir() if path.name not in {"__MACOSX"}]
    if len(children) == 1 and children[0].is_dir():
        return children[0]
    return root


def _write_provenance(destination: Path, materialized: MaterializedSource) -> None:
    payload = {
        "schema_version": 1,
        "source": materialized.source.to_dict(),
        "resolved_ref": materialized.resolved_ref,
        "resolved_sha": materialized.resolved_sha,
        "materialized_at": time.time(),
    }
    path = destination / ".marketplace-source.json"
    atomic_write_text(
        path,
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def _validate_remote_url(url: str, *, resolve_host: bool = True) -> None:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in {"https", "http"} or not parsed.hostname:
        raise MaterializationError("remote marketplace source must use an HTTP(S) URL")
    if parsed.username is not None or parsed.password is not None:
        raise MaterializationError("remote marketplace source must not embed credentials")
    if parsed.fragment:
        raise MaterializationError("remote marketplace source must not contain a URL fragment")
    host = parsed.hostname.casefold().rstrip(".")
    if host in {"localhost", "localhost.localdomain"} or host.endswith(".localhost") or host.endswith(".local"):
        raise MaterializationError("remote marketplace source resolves to a local host")
    try:
        literal_ip = ipaddress.ip_address(host)
    except ValueError:
        literal_ip = None
    if literal_ip is not None and _is_disallowed_remote_ip(literal_ip):
        raise MaterializationError("remote marketplace source resolves to a private address")
    if not resolve_host:
        return
    try:
        addresses = {info[4][0] for info in socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)}
    except OSError as exc:
        raise MaterializationError(f"unable to resolve remote marketplace host: {host}") from exc
    for address in addresses:
        ip = ipaddress.ip_address(address)
        if _is_disallowed_remote_ip(ip):
            raise MaterializationError("remote marketplace source resolves to a private address")


def _is_full_git_sha(value: str) -> bool:
    text = str(value or "").strip()
    return len(text) == 40 and all(char in "0123456789abcdefABCDEF" for char in text)


def _git_args(*args: str) -> list[str]:
    """Build the stable non-interactive Git command prefix used by MiniCode."""
    hooks_path = "NUL" if os.name == "nt" else "/dev/null"
    return [
        "git",
        "-c",
        _GIT_SAFE_BARE_REPOSITORY_CONFIG,
        "-c",
        _GIT_SSH_COMMAND_CONFIG,
        "-c",
        "http.followRedirects=false",
        "-c",
        f"core.hooksPath={hooks_path}",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.symlinks=false",
        "-c",
        "protocol.file.allow=never",
        "-c",
        "protocol.ext.allow=never",
        *args,
    ]


def _validate_untrusted_component(value: str, label: str) -> None:
    """Reject option/control-character injection before argv construction."""

    text = str(value or "")
    if not text:
        raise MaterializationError(f"{label} must not be empty")
    if text.startswith("-"):
        raise MaterializationError(f"{label} must not start with '-'")
    if any(ord(char) < 0x20 or ord(char) == 0x7F for char in text):
        raise MaterializationError(f"{label} contains control characters")


def _git_remote_host(locator: str) -> str:
    value = str(locator or "").strip()
    parsed = urllib.parse.urlparse(value)
    if parsed.scheme:
        if parsed.scheme.lower() not in {"http", "https", "ssh"}:
            raise MaterializationError("git marketplace source must use HTTP(S), SSH, or scp-like syntax")
        if parsed.password is not None:
            raise MaterializationError("git marketplace source must not embed a password")
        if parsed.scheme.lower() in {"http", "https"} and parsed.username is not None:
            raise MaterializationError("HTTP(S) git marketplace source must not embed credentials")
        if parsed.fragment:
            raise MaterializationError("git marketplace source must not contain a URL fragment")
        host = parsed.hostname or ""
    else:
        # Git's scp-like form is ``[user@]host:path``.  A local path or a
        # Windows drive is intentionally not accepted for a remote source.
        if _looks_like_local_path(value) or ":" not in value:
            raise MaterializationError("git marketplace source must be a remote URL")
        if "#" in value:
            raise MaterializationError("git marketplace source must not contain a URL fragment")
        prefix = value.split(":", 1)[0]
        host = prefix.rsplit("@", 1)[-1]
    host = str(host or "").strip().casefold().rstrip(".")
    if not host:
        raise MaterializationError("git marketplace source host is required")
    return host


def _validate_git_locator(locator: str, *, resolve_host: bool = True, proxy_dns: bool = False) -> None:
    _validate_untrusted_component(locator, "git locator")
    host = _git_remote_host(locator)
    if host in {"localhost", "localhost.localdomain"} or host.endswith(".localhost") or host.endswith(".local"):
        raise MaterializationError("git marketplace source resolves to a local host")
    try:
        addresses = {str(ipaddress.ip_address(host))}
        literal = True
    except ValueError:
        addresses = set()
        literal = False
    if not addresses and resolve_host:
        try:
            addresses = {
                str(ipaddress.ip_address(info[4][0]))
                for info in socket.getaddrinfo(host, 22, type=socket.SOCK_STREAM)
                if info[4]
            }
        except OSError as exc:
            raise MaterializationError(f"unable to resolve git marketplace host: {host}") from exc
    for address in addresses:
        ip = ipaddress.ip_address(address)
        # Fake-IP DNS is meaningful only for a hostname sent to an explicit,
        # bound remote-DNS proxy. It never authorizes a literal private target.
        if proxy_dns and not literal and any(ip in network for network in _PROXY_DNS_NETWORKS):
            continue
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_unspecified or ip.is_multicast:
            raise MaterializationError("git marketplace source resolves to a private address")


def _git_proxy_runner(locator: str) -> CommandRunner | None:
    """Resolve and bind the exact HTTP Git route used for proxy-owned DNS.

    DNS exceptions must not depend on proxy-variable presence while Git uses
    a different URL-specific setting, remote override, or NO_PROXY route.
    Config queries are local only; all network commands share this snapshot.
    """
    parsed = urllib.parse.urlsplit(locator)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return None
    env = _command_environment()

    def query(*args: str) -> subprocess.CompletedProcess[str]:
        try:
            return _default_command_runner(_git_args(*args), timeout=5, env=env)
        except Exception as exc:
            raise MaterializationError("unable to resolve Git proxy configuration") from exc

    proxies = urllib.request.getproxies_environment()
    if urllib.request.proxy_bypass_environment(parsed.netloc, proxies):
        return None
    configured = query("config", "--get-urlmatch", "http.proxy", locator)
    remote = query("config", "--get", "remote.origin.proxy")
    if configured.returncode not in {0, 1} or remote.returncode not in {0, 1}:
        raise MaterializationError("unable to resolve Git proxy configuration")
    proxy = (remote.stdout.strip() if remote.returncode == 0 else configured.stdout.strip()
             if configured.returncode == 0 else str(proxies.get(parsed.scheme) or proxies.get("all") or "").strip())
    if not proxy:
        return None
    try:
        _validate_untrusted_component(proxy, "Git proxy")
        proxy_url = urllib.parse.urlsplit(proxy)
        if proxy_url.scheme not in {"http", "https", "socks5h"} or not proxy_url.hostname:
            return None
        _ = proxy_url.port
        if proxy_url.fragment or proxy_url.query:
            return None
    except ValueError:
        return None
    effective = query("ls-remote", "--get-url", "--", locator)
    if effective.returncode != 0 or effective.stdout.strip() != locator:
        # URL rewrites can change both the host and transport after validation.
        # Keep the strict DNS path for these ambiguous configurations.
        return None
    env["MINICODE_MARKETPLACE_PROXY"] = proxy
    env["NO_PROXY"] = env["no_proxy"] = ""
    proxy_options = [
        "--config-env=http.proxy=MINICODE_MARKETPLACE_PROXY",
        f"--config-env=http.{locator}.proxy=MINICODE_MARKETPLACE_PROXY",
        "--config-env=remote.origin.proxy=MINICODE_MARKETPLACE_PROXY",
        "-c", "http.followRedirects=false",
        "-c", f"http.{locator}.followRedirects=false",
    ]
    secrets = [proxy]
    for secret in (proxy_url.username, proxy_url.password):
        if secret:
            secrets.extend((secret, urllib.parse.unquote(secret)))

    def run(args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        extra_env = kwargs.pop("extra_env", None)
        passed_env = kwargs.pop("env", None)
        call_env = dict(env)
        if passed_env is not None:
            call_env.update({str(k): str(v) for k, v in passed_env.items()})
        if extra_env:
            call_env.update({str(k): str(v) for k, v in extra_env.items()})
        call_env["MINICODE_MARKETPLACE_PROXY"] = proxy
        call_env["NO_PROXY"] = call_env["no_proxy"] = ""
        result = _default_command_runner([args[0], *proxy_options, *args[1:]], env=call_env, **kwargs)
        stderr = str(result.stderr or "")
        for secret in sorted(set(secrets), key=len, reverse=True):
            stderr = stderr.replace(secret, "[redacted]")
        return subprocess.CompletedProcess(result.args, result.returncode, result.stdout, stderr)

    return run


def _git_head(
    path: Path,
    *,
    command_runner: CommandRunner | None = None,
    timeout_seconds: float = 10.0,
) -> str:
    runner = command_runner or _default_command_runner
    try:
        result = runner(
            _git_args("-C", str(path), "rev-parse", "HEAD"),
            timeout=timeout_seconds,
        )
    except Exception:
        return ""
    return str(getattr(result, "stdout", "") or "").strip() if result.returncode == 0 else ""


def _command_environment() -> dict[str, str]:
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_ASKPASS"] = ""
    env["GIT_OPTIONAL_LOCKS"] = "0"
    env["GIT_LFS_SKIP_SMUDGE"] = "1"
    env["npm_config_ignore_scripts"] = "true"
    return env


def _default_command_runner(args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
    kwargs.setdefault("stdin", subprocess.DEVNULL)
    extra_env = kwargs.pop("extra_env", None)
    passed_env = kwargs.pop("env", None)
    env = dict(passed_env) if passed_env is not None else _command_environment()
    if extra_env:
        env.update({str(k): str(v) for k, v in extra_env.items()})
    return subprocess.run(args, capture_output=True, text=True, check=False, env=env, **kwargs)


def _runner_accepts_kwarg(runner: CommandRunner, kwarg_name: str) -> bool:
    try:
        sig = inspect.signature(runner)
    except (TypeError, ValueError):
        return False
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD:
            return True
        if param.name == kwarg_name and param.kind in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        ):
            return True
    return False


def _run_command(
    runner: CommandRunner,
    args: list[str],
    *,
    timeout_seconds: float,
    extra_env: Mapping[str, str] | None = None,
) -> Any:
    call_kwargs: dict[str, Any] = {"timeout": timeout_seconds}
    if extra_env:
        clean_extra = {str(k): str(v) for k, v in extra_env.items()}
        if _runner_accepts_kwarg(runner, "extra_env"):
            call_kwargs["extra_env"] = clean_extra
        elif _runner_accepts_kwarg(runner, "env"):
            merged_env = _command_environment()
            merged_env.update(clean_extra)
            call_kwargs["env"] = merged_env
    try:
        result = runner(args, **call_kwargs)
    except Exception as exc:
        raise MaterializationError(f"failed to run {args[0]}: {exc}") from exc
    if result.returncode != 0:
        stderr = str(getattr(result, "stderr", "") or "").strip()
        raise MaterializationError(f"{args[0]} failed: {stderr or result.returncode}")
    return result


def _stage_dir(parent: Path) -> Path:
    path = Path(tempfile.mkdtemp(prefix=".marketplace-stage-", dir=str(parent)))
    return path


def recover_materialization_artifacts(destination: Path) -> dict[str, int]:
    """Recover an interrupted activation for one exact destination.

    ``_activate`` deliberately uses sibling ``.activate`` and ``.backup``
    directories.  A process crash can occur after the old destination was
    moved aside but before the new tree was renamed into place.  On the next
    operation, restore the newest backup when the destination is absent; when
    a destination is present, the activation committed and only stale
    siblings need removal.  Names are matched exactly to avoid touching an
    unrelated cache entry.
    """

    destination = Path(destination).expanduser().absolute()
    parent = destination.parent
    if not parent.is_dir():
        return {"restored": 0, "removed": 0}
    prefix = f".{destination.name}."

    def matching(suffix: str) -> list[Path]:
        result: list[Path] = []
        for candidate in parent.iterdir():
            name = candidate.name
            if not name.startswith(prefix) or not name.endswith(suffix):
                continue
            # UUIDs are generated by _activate.  Keep the boundary strict so
            # a user-created hidden directory cannot be mistaken for a
            # recovery artifact merely by sharing the suffix.
            token = name[len(prefix) : -len(suffix)]
            if len(token) != 32 or any(char not in "0123456789abcdef" for char in token.lower()):
                continue
            if candidate.is_symlink() or not candidate.is_dir():
                continue
            result.append(candidate)
        return result

    activates = matching(".activate")
    backups = matching(".backup")
    removed = 0
    restored = 0

    def remove_artifact(candidate: Path) -> None:
        nonlocal removed
        if candidate.is_dir() and not candidate.is_symlink():
            shutil.rmtree(candidate, ignore_errors=False)
        elif candidate.is_file():
            candidate.unlink()
        else:
            return
        removed += 1

    if destination.exists():
        # The new tree is visible, so its activation committed.  Retaining a
        # backup here only wastes disk and can confuse a later recovery scan.
        for candidate in (*activates, *backups):
            remove_artifact(candidate)
        return {"restored": restored, "removed": removed}

    if backups:
        # There should normally be one backup.  Use mtime only to make a
        # manually interrupted sequence deterministic, then remove the rest.
        backups.sort(key=lambda path: path.stat().st_mtime_ns, reverse=True)
        backups[0].replace(destination)
        restored = 1
        for candidate in (*backups[1:], *activates):
            remove_artifact(candidate)
        return {"restored": restored, "removed": removed}

    # No previous destination can be recovered.  Staged activation trees are
    # safe to discard because they were never made visible at the destination.
    for candidate in activates:
        remove_artifact(candidate)
    return {"restored": restored, "removed": removed}


def _assert_safe_destination(path: Path) -> None:
    if is_windows_reserved_path(path):
        raise MaterializationError("destination contains a reserved path segment")


def _safe_archive_member(value: str) -> Path:
    raw = str(value or "").replace("\\", "/")
    if raw.startswith("/") or raw.startswith("~"):
        raise MaterializationError(f"archive path escapes destination: {value}")
    parts = [part for part in raw.split("/") if part not in {"", "."}]
    if not parts or any(part == ".." for part in parts):
        raise MaterializationError(f"archive path escapes destination: {value}")
    if any(":" in part for part in parts):
        raise MaterializationError(f"archive path contains a drive prefix: {value}")
    # Win32 strips these suffixes, so "x." or "x " would silently overwrite "x".
    if any(part.endswith((".", " ", "\t")) for part in parts):
        raise MaterializationError(f"archive path segment has a trailing dot or space: {value}")
    relative = Path(*parts)
    if is_windows_reserved_path(relative):
        raise MaterializationError(f"archive path contains a reserved segment: {value}")
    return relative


def _normalize_git_url(value: str) -> str:
    value = str(value or "").strip().rstrip("/")
    if value.startswith("https://github.com/") and not value.endswith(".git"):
        return f"{value}.git"
    return value


def _split_ref(value: str) -> tuple[str, str | None]:
    if "#" in value:
        base, ref = value.rsplit("#", 1)
        return base, ref.strip() or None
    if "://" not in value and not value.startswith(("git@", "ssh://")) and "@" in value:
        base, ref = value.rsplit("@", 1)
        return base, ref.strip() or None
    return value, None


def _looks_like_local_path(value: str) -> bool:
    return (
        Path(value).is_absolute()
        or value in {".", ".."}
        or value.startswith(("./", ".\\", "../", "..\\", "~/", "~\\"))
        or (len(value) >= 3 and value[1] == ":" and value[2] in {"/", "\\"})
        or value.startswith(("\\\\",))
    )


def _looks_like_github_shorthand(value: str) -> bool:
    parts = value.split("/", 2)
    return len(parts) == 2 and all(part and all(char.isalnum() or char in "-_.@" for char in part) for part in parts)


def _looks_like_archive(value: str) -> bool:
    lower = str(value or "").casefold().split("?", 1)[0].split("#", 1)[0]
    return lower.endswith((".zip", ".tar", ".tgz", ".tar.gz", ".tar.bz2", ".tar.xz"))


def _looks_like_npm_package(value: str) -> bool:
    if value.startswith("@"):
        return "/" in value and all(char.isalnum() or char in "-_.@/" for char in value)
    return "/" not in value and all(char.isalnum() or char in "-_.@" for char in value)


def is_safe_marketplace_name(value: str) -> bool:
    return is_valid_identifier(value, "local")
