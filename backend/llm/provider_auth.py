"""MiniCode-owned provider credential storage."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import inspect
import json
import os
import threading
import weakref
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from filelock import AsyncFileLock, FileLock

from backend.async_cleanup import to_thread_cancel_safe
from backend.vault import EnvVault
from backend.vault.store import VaultReadError


def _auth_lock_root() -> Path:
    state_override = os.environ.get("MINICODE_STATE_ROOT", "").strip()
    if state_override:
        base = Path(state_override).expanduser()
    else:
        from backend.config import STATE_ROOT

        base = Path(STATE_ROOT)
    return base / ".minicode" / "locks" / "provider-auth"


def _ensure_private_lock_dir(lock_path: Path) -> None:
    lock_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with contextlib.suppress(OSError):
        os.chmod(lock_path.parent, 0o700)


_ASYNC_LOCKS_GUARD = threading.Lock()
_ASYNC_LOCKS: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, dict[str, asyncio.Lock]]" = (
    weakref.WeakKeyDictionary()
)


def _credential_name(provider_id: str) -> str:
    digest = hashlib.sha256(provider_id.encode("utf-8")).hexdigest()[:24].upper()
    return f"MINICODE_PROVIDER_CREDENTIAL_{digest}"


class ProviderCredentialCorruptError(RuntimeError):
    """A stored provider credential exists but cannot be interpreted.

    This is deliberately distinct from "no credential stored": treating a
    corrupt blob as absent would silently present the provider as
    unauthenticated and hide the reason the login stopped working.
    """


class ProviderAuthStorage:
    """Store MiniCode provider credentials in the OS-backed vault."""

    def __init__(self, vault: EnvVault | None = None) -> None:
        self._vault = vault or EnvVault()

    def _mutation_lock_path(self, provider_id: str) -> Path:
        vault_path = getattr(self._vault, "_path", None)
        vault_identity = (
            str(Path(vault_path).resolve())
            if vault_path is not None
            else f"vault-object:{id(self._vault)}"
        )
        digest = hashlib.sha256(
            f"{vault_identity}\0{_credential_name(provider_id)}".encode(
                "utf-8", errors="replace"
            )
        ).hexdigest()
        return _auth_lock_root() / f"{digest}.lock"

    def _async_mutation_lock(self, provider_id: str) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        key = str(self._mutation_lock_path(provider_id))
        with _ASYNC_LOCKS_GUARD:
            locks = _ASYNC_LOCKS.setdefault(loop, {})
            lock = locks.get(key)
            if lock is None:
                lock = asyncio.Lock()
                locks[key] = lock
            return lock

    def get(self, provider_id: str) -> dict[str, Any] | None:
        try:
            raw = self._vault.get(_credential_name(provider_id))
        except VaultReadError as exc:
            raise ProviderCredentialCorruptError(
                f'Stored credential for provider "{provider_id}" cannot be read'
            ) from exc
        if raw is None:
            return None
        try:
            value = json.loads(raw)
        except (TypeError, ValueError) as exc:
            raise ProviderCredentialCorruptError(
                f'Stored credential for provider "{provider_id}" is not readable JSON'
            ) from exc
        if not isinstance(value, Mapping):
            raise ProviderCredentialCorruptError(
                f'Stored credential for provider "{provider_id}" is not a credential object'
            )
        if value.get("type") not in {"oauth", "api_key"}:
            raise ProviderCredentialCorruptError(
                f'Stored credential for provider "{provider_id}" has an unsupported '
                f"credential type"
            )
        return dict(value)

    def _set_unlocked(self, provider_id: str, credentials: Mapping[str, Any]) -> None:
        payload = dict(credentials)
        if payload.get("type") not in {"oauth", "api_key"}:
            raise ValueError("Provider credential type must be 'oauth' or 'api_key'")
        self._vault.set(
            _credential_name(provider_id),
            json.dumps(payload, separators=(",", ":"), ensure_ascii=True),
            description=f"{provider_id} provider credentials",
            scope="global",
        )

    def _delete_unlocked(self, provider_id: str) -> bool:
        return self._vault.delete(_credential_name(provider_id))

    def set(self, provider_id: str, credentials: Mapping[str, Any]) -> None:
        payload = dict(credentials)
        if payload.get("type") not in {"oauth", "api_key"}:
            raise ValueError("Provider credential type must be 'oauth' or 'api_key'")
        clean_id = str(provider_id or "").strip() or provider_id
        lock_path = self._mutation_lock_path(clean_id)
        _ensure_private_lock_dir(lock_path)
        with FileLock(str(lock_path), timeout=60):
            self._set_unlocked(provider_id, payload)

    def delete(self, provider_id: str) -> bool:
        clean_id = str(provider_id or "").strip() or provider_id
        lock_path = self._mutation_lock_path(clean_id)
        _ensure_private_lock_dir(lock_path)
        with FileLock(str(lock_path), timeout=60):
            return self._delete_unlocked(provider_id)

    async def modify(self, provider_id: str, fn: Any) -> dict[str, Any] | None:
        """Run a serialized credential read-modify-write transaction.

        OAuth refresh must hold the provider lock across the network exchange:
        rotated refresh tokens are single-use for some providers, so a later
        compare-and-set is not sufficient.  The asyncio lock prevents another
        task in this process from relying on process-reentrant file-lock
        semantics; ``AsyncFileLock`` extends the same exclusion to other
        MiniCode processes using this vault.
        """

        if not callable(fn):
            raise TypeError("credential modifier must be callable")
        clean_id = str(provider_id or "").strip()
        if not clean_id:
            raise ValueError("provider id must not be empty")
        lock_path = self._mutation_lock_path(clean_id)
        await to_thread_cancel_safe(_ensure_private_lock_dir, lock_path)
        async with self._async_mutation_lock(clean_id):
            process_lock = AsyncFileLock(
                str(lock_path),
                timeout=60,
                thread_local=False,
                run_in_executor=True,
            )
            async with process_lock:
                current = await to_thread_cancel_safe(self.get, clean_id)
                next_value = fn(dict(current) if current is not None else None)
                if inspect.isawaitable(next_value):
                    next_value = await next_value
                if next_value is None:
                    return current
                if not isinstance(next_value, Mapping):
                    raise ValueError("credential modifier must return a credential object")
                payload = dict(next_value)
                await to_thread_cancel_safe(self._set_unlocked, clean_id, payload)
                return payload

    async def delete_serialized(self, provider_id: str) -> bool:
        """Delete one credential under the same lock used by ``modify``."""

        clean_id = str(provider_id or "").strip()
        if not clean_id:
            return False
        lock_path = self._mutation_lock_path(clean_id)
        await to_thread_cancel_safe(_ensure_private_lock_dir, lock_path)
        async with self._async_mutation_lock(clean_id):
            process_lock = AsyncFileLock(
                str(lock_path),
                timeout=60,
                thread_local=False,
                run_in_executor=True,
            )
            async with process_lock:
                return await to_thread_cancel_safe(self._delete_unlocked, clean_id)


__all__ = ["ProviderAuthStorage"]
