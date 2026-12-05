"""Pinned remote ripgrep preparation from the native workspaceSearch service."""
from __future__ import annotations

import asyncio
import hashlib
import io
import logging
import posixpath
import tarfile
from uuid import uuid4
from weakref import WeakKeyDictionary

import anyio
import httpx

from backend.application_network import application_http_client

from .file_content_search import FileSearchHost

logger = logging.getLogger(__name__)

REMOTE_COMMAND_TIMEOUT_SECONDS = 10.0
REMOTE_COMMAND_OUTPUT_LIMIT = 4096
RIPGREP_DOWNLOAD_TIMEOUT = httpx.Timeout(connect=15.0, read=30.0, write=15.0, pool=15.0)

RIPGREP_RELEASE = "15.2.0"
RIPGREP_RUNTIMES = {
    "macos-arm64": {"target": "aarch64-apple-darwin", "archive_size": 1764284,
        "archive_sha256": "3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4",
        "binary_size": 4014576, "binary_sha256": "a326a1fb48074202e9ad41e4cd1e389eeea372c8c6f7d7e80da81176d5d9430e"},
    "macos-x86_64": {"target": "x86_64-apple-darwin", "archive_size": 1878284,
        "archive_sha256": "af7825fcc69a2afc7a7aea55fc9af90e26421d8f20fe59df32e233c0b8a231c1",
        "binary_size": 4387000, "binary_sha256": "0c9a0066db0d26b640777db88045b0ccdd58509a746700e43e1c4ff8707a5ed0"},
    "linux-arm64": {"target": "aarch64-unknown-linux-gnu", "archive_size": 1854661,
        "archive_sha256": "a740b91c82eaf9914cfedd353572f2791cbe0162c84101ee0951058f4dcbc90d",
        "binary_size": 4506992, "binary_sha256": "e36d0eb52e70696bdf1781392722e05a21bb91d3b7b762ef5ec20e5df2ec687b"},
    "linux-x86_64": {"target": "x86_64-unknown-linux-musl", "archive_size": 2265718,
        "archive_sha256": "33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c",
        "binary_size": 5408904, "binary_sha256": "e62198eb19b136b88c330af83647b5a962cb99b6b1f066758568f12de1974849"},
}

_REMOTE_PATH_SEARCH = r'''set -ef
for root do
  case "$root" in /*) ;; *) exit 2 ;; esac
  root=$(CDPATH= cd -P "$root" && printf '%s/' "${PWD%/}") || exit 2
  shift
  set -- "$@" "$root"
done
IFS=:
for directory in $PATH; do
  case "$directory" in /*) ;; *) continue ;; esac
  directory=$(CDPATH= cd -P "$directory" 2>/dev/null && printf '%s/' "${PWD%/}") || continue
  for root do
    case "$directory" in "$root"*) continue 2 ;; esac
  done
  candidate="${directory}rg"
  if test -f "$candidate" && test ! -L "$candidate" && test -x "$candidate"; then
    printf '%s\n' "$candidate"
    exit 0
  fi
done
exit 1'''

_VERIFY_CACHED = 'test -f "$1"; test ! -L "$1"; ' \
    'if command -v sha256sum >/dev/null 2>&1; then digest=$(sha256sum < "$1"); ' \
    'elif command -v shasum >/dev/null 2>&1; then digest=$(shasum -a 256 < "$1"); else exit 1; fi; ' \
    'test "${digest%% *}" = "$2"; test -x "$1" || chmod 500 "$1"'


def verify_ripgrep_payload(contents: bytes, size: int, digest: str) -> bytes:
    if len(contents) != size or hashlib.sha256(contents).hexdigest() != digest:
        raise OSError("File search download verification failed")
    return contents


def ripgrep_archive_binary(contents: bytes, runtime: dict) -> bytes:
    verify_ripgrep_payload(contents, runtime["archive_size"], runtime["archive_sha256"])
    name = f"ripgrep-{RIPGREP_RELEASE}-{runtime['target']}/rg"
    with tarfile.open(fileobj=io.BytesIO(contents), mode="r:gz") as archive:
        entry = archive.getmember(name)
        if not entry.isfile():
            raise OSError("File search archive did not contain a regular executable")
        with archive.extractfile(entry) as binary:
            result = binary.read(runtime["binary_size"] + 1)
    return verify_ripgrep_payload(result, runtime["binary_size"], runtime["binary_sha256"])


class RemoteRipgrep:
    def __init__(self):
        self.installs = WeakKeyDictionary()
        self.verified = WeakKeyDictionary()
        self.closed = False

    async def resolve(self, host: FileSearchHost, roots) -> str:
        found = await host.command(
            ["/bin/sh", "-c", _REMOTE_PATH_SEARCH, "sh", *(root.native for root in roots)],
            timeout=REMOTE_COMMAND_TIMEOUT_SECONDS,
            output_limit=REMOTE_COMMAND_OUTPUT_LIMIT,
        )
        if found.returncode == 0:
            return found.stdout.decode("utf-8").strip()
        if found.returncode == 1:
            return await self.get(host)
        raise OSError("Could not find file search on the connected machine")

    async def get(self, host: FileSearchHost) -> str:
        if self.closed:
            raise asyncio.CancelledError
        environment = host.environment
        task = self.installs.get(environment)
        if task is None:
            async def prepare():
                async with host.borrow_for_install() as captured:
                    async with asyncio.timeout(120):
                        return await self.install(captured)
            task = asyncio.create_task(prepare(), name="remote-file-search-install")
            self.installs[environment] = task
            def completed(finished):
                if self.installs.get(environment) is finished:
                    del self.installs[environment]
                if not finished.cancelled() and (error := finished.exception()) is not None:
                    logger.error("Remote file search preparation failed", exc_info=(type(error), error, error.__traceback__))
            task.add_done_callback(completed)
        # The app service owns preparation. A cancelled query does not cancel another query's installer.
        return await asyncio.shield(task)

    async def _command(
        self,
        host,
        script,
        *args,
        timeout: float = REMOTE_COMMAND_TIMEOUT_SECONDS,
        output_limit: int = REMOTE_COMMAND_OUTPUT_LIMIT,
    ) -> str:
        result = await host.command(
            ["/bin/sh", "-c", f"set -eu; PATH=/usr/bin:/bin:/usr/sbin:/sbin; export PATH; {script}", "sh", *args],
            timeout=timeout,
            output_limit=output_limit,
        )
        if result.returncode != 0:
            raise OSError(result.stderr.decode("utf-8", errors="replace").strip()
                or "Could not prepare file search on the connected machine")
        return result.stdout.decode("utf-8").strip()

    async def _download(self, url: str, runtime: dict) -> bytes:
        result = bytearray()
        async with application_http_client(
            url,
            follow_redirects=True,
            timeout=RIPGREP_DOWNLOAD_TIMEOUT,
        ) as client:
            async with client.stream("GET", url) as response:
                if not response.is_success:
                    raise OSError(f"Could not download file search ({response.status_code})")
                async for chunk in response.aiter_bytes():
                    result.extend(chunk)
                    if len(result) > runtime["archive_size"]:
                        raise OSError("File search download exceeded its pinned size")
        return verify_ripgrep_payload(bytes(result), runtime["archive_size"], runtime["archive_sha256"])

    async def install(self, host: FileSearchHost) -> str:
        cached = self.verified.get(host.environment)
        if cached is not None:
            try:
                await self._command(host, _VERIFY_CACHED, cached["path"], cached["sha256"])
                return cached["path"]
            except Exception:
                logger.warning("Previously verified file search runtime changed", exc_info=True)
            del self.verified[host.environment]
        architecture, home = await asyncio.gather(self._command(host, "uname -m"),
            self._command(host, 'printf %s "${CODEX_HOME:-$HOME/.codex}"'))
        architecture = "arm64" if architecture in ("arm64", "aarch64") else architecture
        runtime = RIPGREP_RUNTIMES.get(f"{host.platform_os}-{architecture}")
        if runtime is None or not posixpath.isabs(home):
            raise OSError("File search is not supported on this connected machine")
        directory = posixpath.join(home, "file-search-runtimes")
        await self._command(host, 'umask 077; mkdir -p "$1"; test ! -L "$1"; chmod 700 "$1"', directory)
        path = posixpath.join(directory, f"rg-{runtime['binary_sha256']}")
        try:
            metadata = await host.environment.filesystem.get_metadata(host.resolve(path).uri,
                sandbox=host.sandbox, follow_symlinks=False)
        except Exception:
            metadata = None  # Native stat treats an unavailable old runtime as a fresh preparation.
        if metadata is not None and metadata["isFile"] and not metadata["isSymlink"]:
            try:
                contents = await host.environment.filesystem.read_file(host.resolve(path).uri, sandbox=host.sandbox)
                verify_ripgrep_payload(contents, runtime["binary_size"], runtime["binary_sha256"])
                await self._command(host, 'test ! -L "$1"; chmod 500 "$1"; exec "$1" --version', path)
                self.verified[host.environment] = {"path": path, "sha256": runtime["binary_sha256"]}
                return path
            except Exception:
                logger.warning("Existing file search runtime failed native verification", exc_info=True)
        url = f"https://github.com/BurntSushi/ripgrep/releases/download/{RIPGREP_RELEASE}/ripgrep-{RIPGREP_RELEASE}-{runtime['target']}.tar.gz"
        binary = ripgrep_archive_binary(await self._download(url, runtime), runtime)
        temporary = posixpath.join(directory, f".install-{uuid4()}")
        await self._command(host, 'umask 077; mkdir "$1"', temporary)
        try:
            staging_path = posixpath.join(temporary, "rg")
            await host.environment.filesystem.write_file(host.resolve(staging_path).uri, binary, sandbox=host.sandbox)
            await self._command(host, 'chmod 500 "$1"; test ! -d "$2"; mv -f "$1" "$2"', staging_path, path)
            try:
                await self._command(host, 'exec "$1" --version', path)
            except Exception as error:
                message = "The connected machine could not run file search. Linux ARM64 requires glibc." \
                    if host.platform_os == "linux" and architecture == "arm64" \
                    else "The connected machine could not run the downloaded file search tool"
                raise OSError(message) from error
            self.verified[host.environment] = {"path": path, "sha256": runtime["binary_sha256"]}
            return path
        finally:
            with anyio.CancelScope(shield=True):
                await host.environment.filesystem.remove(host.resolve(temporary).uri, sandbox=host.sandbox, recursive=True, force=True)

    async def aclose(self) -> None:
        self.closed = True
        tasks = list(self.installs.values())
        for task in tasks:
            task.cancel()
        with anyio.CancelScope(shield=True):
            await asyncio.gather(*tasks, return_exceptions=True)
