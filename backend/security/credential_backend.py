"""Load the OS credential backend with Codex-parity store modes (`auto`/`file`/`keyring`/`ephemeral`)."""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
import sys
import threading
from typing import Any

from backend.atomic_io import atomic_write_text, file_mutation_locks

logger = logging.getLogger(__name__)

VALID_CREDENTIAL_STORE_MODES = frozenset({"auto", "file", "keyring", "ephemeral"})


class CredentialBackendError(RuntimeError):
    """Raised when a credential backend fails to read, write, or delete a secret."""


class CredentialDeleteRefused(CredentialBackendError):
    """The keychain did not permit deletion and nothing was removed."""


class CredentialNotFoundError(CredentialBackendError):
    """Raised when deleting a credential that does not exist."""


class _EphemeralCredentialBackend:
    """Process-local in-memory credential store (Codex `Ephemeral` mode)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._store: dict[tuple[str, str], str] = {}

    def get_password(self, service: str, username: str) -> str | None:
        with self._lock:
            return self._store.get((service, username))

    def set_password(self, service: str, username: str, password: str) -> None:
        with self._lock:
            self._store[(service, username)] = password

    def delete_password(self, service: str, username: str) -> None:
        with self._lock:
            if (service, username) not in self._store:
                raise CredentialNotFoundError(f"Credential not found for {service}:{username}")
            self._store.pop((service, username), None)


class _FileCredentialBackend:
    """Mode-0600 JSON credential file store (Codex `File` mode & headless `Auto` fallback)."""

    def __init__(self, file_path: Path | None = None) -> None:
        self._path_override = file_path

    def _path(self) -> Path:
        if self._path_override is not None:
            return self._path_override
        from backend.config import STATE_ROOT

        return STATE_ROOT / ".minicode" / "credentials.json"

    def _read_unlocked(self, path: Path) -> dict[str, dict[str, str]]:
        if not path.exists():
            return {}
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise CredentialBackendError("Local credential file could not be read") from exc
        if not isinstance(raw, dict):
            raise CredentialBackendError("Local credential file has an invalid structure")
        services = raw.get("services")
        if services is None:
            return {}
        if not isinstance(services, dict):
            raise CredentialBackendError("Local credential file services entry must be an object")
        return {
            str(svc): {str(k): str(v) for k, v in entries.items() if isinstance(v, str)}
            for svc, entries in services.items()
            if isinstance(entries, dict)
        }

    def _write_unlocked(self, path: Path, services: dict[str, dict[str, str]]) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(path.parent, 0o700)
        except OSError:
            pass
        payload = json.dumps({"version": 1, "services": services}, ensure_ascii=False, indent=2) + "\n"
        if not path.exists():
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
            if hasattr(os, "O_NOFOLLOW"):
                flags |= os.O_NOFOLLOW
            try:
                fd = os.open(path, flags, 0o600)
            except FileExistsError:
                pass
            else:
                os.close(fd)
        try:
            atomic_write_text(path, payload)
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
        except OSError as exc:
            raise CredentialBackendError("Local credential file could not be written") from exc

    def get_password(self, service: str, username: str) -> str | None:
        path = self._path()
        if not path.exists():
            return None
        with file_mutation_locks([path]):
            services = self._read_unlocked(path)
            return services.get(service, {}).get(username)

    def set_password(self, service: str, username: str, password: str) -> None:
        path = self._path()
        with file_mutation_locks([path]):
            services = self._read_unlocked(path)
            services.setdefault(service, {})[username] = password
            self._write_unlocked(path, services)

    def delete_password(self, service: str, username: str) -> None:
        path = self._path()
        if not path.exists():
            raise CredentialNotFoundError(f"Credential not found for {service}:{username}")
        with file_mutation_locks([path]):
            services = self._read_unlocked(path)
            bucket = services.get(service)
            if not bucket or username not in bucket:
                raise CredentialNotFoundError(f"Credential not found for {service}:{username}")
            bucket.pop(username, None)
            if not bucket:
                services.pop(service, None)
            self._write_unlocked(path, services)


class _KeyringCredentialProxy:
    """Prefer the OS backend and retain access to existing file-mode records."""

    def __init__(
        self,
        keyring_module: Any,
        file_backend: _FileCredentialBackend | None,
        unavailable_errors: tuple[type[Exception], ...],
        write_fallback_errors: tuple[type[Exception], ...] = (),
    ) -> None:
        self._keyring = keyring_module
        self._file = file_backend
        self._unavailable_errors = unavailable_errors
        self._write_fallback_errors = write_fallback_errors or unavailable_errors

    def get_password(self, service: str, username: str) -> str | None:
        try:
            value = self._keyring.get_password(service, username)
        except self._unavailable_errors:
            if self._file is None:
                raise
            return self._file.get_password(service, username)
        if value is not None or self._file is None:
            return value
        # Support reading a secret previously saved in file fallback during headless mode.
        return self._file.get_password(service, username)

    def set_password(self, service: str, username: str, password: str) -> None:
        try:
            self._keyring.set_password(service, username, password)
        except self._write_fallback_errors:
            if self._file is None:
                raise
            self._file.set_password(service, username, password)
            return
        if self._file is None:
            return
        # Evict any older headless fallback copy so a revoked/removed keyring entry
        # cannot later resurrect a stale credential from the fallback file.
        try:
            self._file.delete_password(service, username)
        except CredentialNotFoundError:
            pass
        except CredentialBackendError:
            logger.debug("Could not prune stale fallback file credential for %s:%s", service, username)

    def delete_password(self, service: str, username: str) -> None:
        deleted_keyring = False
        try:
            self._keyring.delete_password(service, username)
            deleted_keyring = True
        except self._unavailable_errors:
            pass
        except Exception as exc:
            # Propagate non-delete errors from a live OS keyring; handle not-found cleanly below.
            from keyring.errors import PasswordDeleteError

            if not isinstance(exc, PasswordDeleteError):
                raise
            # keyring 25 wraps both Keychain cancellation and a missing item in
            # PasswordDeleteError. Only the latter may remove a fallback copy.
            if sys.platform == "darwin":
                api = sys.modules.get("keyring.backends.macOS.api")
                if exc.__cause__ is None:
                    # Older backends report missing and canceled identically.
                    # Confirm absence in all enabled stores before forgetting it.
                    try:
                        absent = self.get_password(service, username) is None
                    except Exception as check_error:
                        raise CredentialDeleteRefused("Keychain could not confirm deletion") from check_error
                    if absent:
                        raise CredentialNotFoundError("Credential not found") from exc
                if not isinstance(exc.__cause__, getattr(api, "NotFound", ())):
                    raise CredentialDeleteRefused("Keychain refused to delete the credential") from exc
        deleted_file = False
        if self._file is not None:
            try:
                self._file.delete_password(service, username)
                deleted_file = True
            except CredentialNotFoundError:
                pass
        if not deleted_keyring and not deleted_file:
            raise CredentialNotFoundError(f"Credential not found for {service}:{username}")


_EPHEMERAL_BACKEND = _EphemeralCredentialBackend()
_FILE_BACKEND = _FileCredentialBackend()


def resolve_credential_store_mode(
    *,
    purpose: str = "auth",
    explicit_mode: str | None = None,
) -> str:
    """Resolve `auto` | `file` | `keyring` | `ephemeral` from explicit arg, env, or effective config."""
    for candidate in (
        explicit_mode,
        os.environ.get("MINICODE_CREDENTIALS_STORE"),
        os.environ.get("CODEX_CREDENTIALS_STORE"),
    ):
        if isinstance(candidate, str) and candidate.strip().lower() in VALID_CREDENTIAL_STORE_MODES:
            return candidate.strip().lower()
    try:
        from backend.config import load_config_layer_stack

        effective = load_config_layer_stack(cwd=None).effective_config()
        key = "mcp_oauth_credentials_store" if purpose == "mcp_oauth" else "cli_auth_credentials_store"
        configured = effective.get(key)
        if isinstance(configured, str) and configured.strip().lower() in VALID_CREDENTIAL_STORE_MODES:
            return configured.strip().lower()
    except Exception:
        pass
    return "auto"


def _keyring_is_unavailable(keyring_module: Any) -> bool:
    try:
        backend = keyring_module.get_keyring()
    except Exception:
        return True
    try:
        from keyring.backends import fail, null

        if isinstance(backend, (fail.Keyring, null.Keyring)):
            return True
    except Exception:
        pass
    cls_name = f"{type(backend).__module__}.{type(backend).__name__}".lower()
    return ".fail." in cls_name or ".null." in cls_name


def load_credential_backend(
    *,
    purpose: str = "auth",
    store_mode: str | None = None,
    file_path: Path | None = None,
) -> tuple[Any, tuple[type[Exception], ...], tuple[type[Exception], ...]]:
    """Return `(backend, credential_errors, delete_not_found_errors)` respecting configured store mode.

    Importing `keyring` stays lazy and is completely avoided in `file` and `ephemeral` modes.
    """
    mode = resolve_credential_store_mode(purpose=purpose, explicit_mode=store_mode)
    file_backend = _FileCredentialBackend(file_path) if file_path is not None else _FILE_BACKEND
    if mode == "ephemeral":
        return _EPHEMERAL_BACKEND, (CredentialBackendError,), (CredentialNotFoundError,)
    if mode == "file":
        return file_backend, (CredentialBackendError,), (CredentialNotFoundError,)

    # Importing keyring discovers platform support. Keep that work outside
    # configuration, tool catalog and empty credential-index reads.
    try:
        import keyring
        from keyring.errors import (
            InitError,
            KeyringError,
            KeyringLocked,
            NoKeyringError,
            PasswordDeleteError,
            PasswordSetError,
        )
    except ImportError as exc:
        if mode == "auto":
            if sys.platform == "darwin":
                raise CredentialBackendError("Keychain support is unavailable") from exc
            logger.debug("OS keyring package unavailable; falling back to mode-0600 file credential store: %s", exc)
            return file_backend, (CredentialBackendError,), (CredentialNotFoundError,)
        raise

    errors: tuple[type[Exception], ...] = (KeyringError, CredentialBackendError)
    delete_errors: tuple[type[Exception], ...] = (PasswordDeleteError, CredentialNotFoundError)
    if os.name == "nt":
        import pywintypes

        errors += (pywintypes.error,)

    if mode == "keyring":
        if sys.platform == "darwin":
            return _KeyringCredentialProxy(keyring, None, ()), errors, delete_errors
        return keyring, errors, delete_errors

    # A locked or unavailable macOS Keychain is not consent to write plaintext.
    # Existing file entries remain readable only after a successful native miss.
    if _keyring_is_unavailable(keyring):
        if sys.platform == "darwin":
            raise CredentialBackendError("Keychain is unavailable")
        logger.debug("No working OS keyring detected; using mode-0600 local file credential store.")
        return file_backend, errors, delete_errors

    if sys.platform == "darwin":
        return _KeyringCredentialProxy(keyring, file_backend, ()), errors, delete_errors

    return (
        _KeyringCredentialProxy(
            keyring,
            file_backend,
            (NoKeyringError, InitError, KeyringLocked),
            write_fallback_errors=(NoKeyringError, InitError, KeyringLocked, PasswordSetError),
        ),
        errors,
        delete_errors,
    )
