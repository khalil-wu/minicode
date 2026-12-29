"""Credential storage must distinguish an explicit fallback from a refused keychain request."""

from __future__ import annotations

import sys
from types import SimpleNamespace

import keyring
from keyring.errors import InitError, KeyringLocked, NoKeyringError, PasswordDeleteError, PasswordSetError
import pytest

from backend.security import credential_backend as storage


@pytest.fixture
def mac_store(tmp_path, monkeypatch):
    mock_api = SimpleNamespace(NotFound=FileNotFoundError)
    platform = SimpleNamespace(platform="darwin", modules={"keyring.backends.macOS.api": mock_api})
    monkeypatch.setattr(storage, "sys", platform)
    # Even on a Mac these tests never use the OS backend.
    monkeypatch.setattr(keyring, "get_keyring", lambda: object())
    return tmp_path / "credentials.json"


@pytest.mark.parametrize("error", [KeyringLocked, PasswordSetError, InitError, NoKeyringError])
def test_mac_auto_refuses_plaintext_after_failed_save(mac_store, monkeypatch, error):
    calls = []

    def reject(service, name, value):
        calls.append((service, name))
        raise error("mock refusal")

    monkeypatch.setattr(keyring, "set_password", reject)
    backend, errors, _ = storage.load_credential_backend(store_mode="auto", file_path=mac_store)
    with pytest.raises(errors):
        backend.set_password("test", "first", "example-value")
    assert calls == [("test", "first")]
    assert not mac_store.exists()


@pytest.mark.parametrize("operation", ["read", "write", "delete"])
def test_mac_denial_leaves_older_fallback_untouched(mac_store, monkeypatch, operation):
    explicit, _, _ = storage.load_credential_backend(store_mode="file", file_path=mac_store)
    explicit.set_password("test", "item", "old-value")
    before = mac_store.read_bytes()

    def deny(*_args):
        raise KeyringLocked("mock access denied")

    methods = {"read": "get_password", "write": "set_password", "delete": "delete_password"}
    monkeypatch.setattr(keyring, methods[operation], deny)
    backend, errors, _ = storage.load_credential_backend(store_mode="auto", file_path=mac_store)
    with pytest.raises(errors):
        if operation == "write":
            backend.set_password("test", "item", "replacement")
        elif operation == "delete":
            backend.delete_password("test", "item")
        else:
            backend.get_password("test", "item")
    assert mac_store.read_bytes() == before


def test_mac_auto_distinguishes_canceled_delete_from_missing_entry(mac_store, monkeypatch):
    def deny(*_args):
        raise PasswordDeleteError("mock deletion failed") from PermissionError("canceled")

    monkeypatch.setattr(keyring, "delete_password", deny)
    backend, _, missing = storage.load_credential_backend(store_mode="auto", file_path=mac_store)
    with pytest.raises(storage.CredentialBackendError) as exc:
        backend.delete_password("test", "item")
    assert not isinstance(exc.value, missing)
    assert not mac_store.exists()


@pytest.mark.parametrize("mode", ["auto", "keyring"])
def test_unknown_delete_failure_preserves_the_stored_record(mac_store, monkeypatch, mode):
    from backend.vault.store import EnvVault

    monkeypatch.setenv("MINICODE_CREDENTIALS_STORE", mode)
    vault = EnvVault(mac_store.parent / "vault.json")
    vault.set("existing", "current-value")
    index = (mac_store.parent / "vault.json").read_bytes()

    def deny(*_args):
        raise PasswordDeleteError("mock refusal without underlying status")

    monkeypatch.setattr(keyring, "delete_password", deny)
    monkeypatch.setattr(keyring, "set_password", lambda *_: pytest.fail("refusal must not issue a second write"))
    with pytest.raises(RuntimeError, match="rejected"):
        vault.delete("existing")
    assert (mac_store.parent / "vault.json").read_bytes() == index
    assert vault.get("existing") == "current-value"


def test_canceling_family_deletion_restores_prior_members_without_rewriting_others(mac_store, monkeypatch):
    from backend.vault.store import EnvVault

    monkeypatch.setenv("MINICODE_CREDENTIALS_STORE", "auto")
    vault = EnvVault(mac_store.parent / "vault.json")
    original = {name: (name + "-value", "", "global") for name in ("first", "second", "last")}
    vault.set_many(original)
    before = (mac_store.parent / "vault.json").read_bytes()
    save, delete = keyring.set_password, keyring.delete_password
    writes = []

    def record(service, name, value):
        writes.append(name)
        save(service, name, value)

    def deny_second(service, name):
        if name == "second":
            raise PasswordDeleteError("mock canceled") from PermissionError("canceled")
        delete(service, name)

    monkeypatch.setattr(keyring, "delete_password", deny_second)
    monkeypatch.setattr(keyring, "set_password", record)
    with pytest.raises(RuntimeError, match="rejected"):
        vault.set_many({name: (None, "", "") for name in original})
    assert writes == ["first"]
    assert (mac_store.parent / "vault.json").read_bytes() == before
    assert all(vault.get(name) == entry[0] for name, entry in original.items())


def test_unknown_delete_status_with_locked_read_preserves_legacy_file(mac_store, monkeypatch):
    def deny(*_args):
        raise PasswordDeleteError("undetermined status")

    def locked(*_args):
        raise KeyringLocked("mock locked")

    explicit, _, _ = storage.load_credential_backend(store_mode="file", file_path=mac_store)
    explicit.set_password("test", "item", "older-value")
    before = mac_store.read_bytes()
    monkeypatch.setattr(keyring, "delete_password", deny)
    monkeypatch.setattr(keyring, "get_password", locked)
    backend, _, missing = storage.load_credential_backend(store_mode="auto", file_path=mac_store)
    with pytest.raises(storage.CredentialDeleteRefused) as error:
        backend.delete_password("test", "item")
    assert not isinstance(error.value, missing)
    assert mac_store.read_bytes() == before


@pytest.mark.parametrize("fallback", [False, True])
def test_unchained_delete_error_requires_confirmed_absence(mac_store, monkeypatch, fallback):
    def deny(*_args):
        raise PasswordDeleteError("missing or canceled")

    monkeypatch.setattr(keyring, "delete_password", deny)
    backend, _, missing = storage.load_credential_backend(store_mode="auto", file_path=mac_store)
    if fallback:
        explicit, _, _ = storage.load_credential_backend(store_mode="file", file_path=mac_store)
        explicit.set_password("test", "item", "older-value")
        before = mac_store.read_bytes()
        with pytest.raises(storage.CredentialBackendError) as exc:
            backend.delete_password("test", "item")
        assert not isinstance(exc.value, missing)
        assert mac_store.read_bytes() == before
    else:
        with pytest.raises(missing):
            backend.delete_password("test", "missing")
        assert not mac_store.exists()


def test_mac_auto_recognizes_native_missing_item_without_a_second_lookup(mac_store, monkeypatch):
    def missing(*_args):
        raise PasswordDeleteError("mock missing") from FileNotFoundError("no matching item")

    monkeypatch.setattr(keyring, "get_password", lambda *_: pytest.fail("extra lookup"))
    monkeypatch.setattr(keyring, "delete_password", missing)
    backend, _, errors = storage.load_credential_backend(store_mode="auto", file_path=mac_store)
    with pytest.raises(errors):
        backend.delete_password("test", "missing")
    assert not mac_store.exists()


def test_mac_initialization_failure_cannot_select_a_file(mac_store, monkeypatch):
    def deny():
        raise KeyringLocked("backend initialization canceled")

    monkeypatch.setattr(keyring, "get_keyring", deny)
    with pytest.raises(storage.CredentialBackendError):
        backend, _, _ = storage.load_credential_backend(store_mode="auto", file_path=mac_store)
        backend.set_password("test", "item", "new-value")
    assert not mac_store.exists()


def test_mac_missing_support_does_not_create_plaintext(mac_store, monkeypatch):
    monkeypatch.setitem(sys.modules, "keyring", None)
    with pytest.raises(storage.CredentialBackendError):
        storage.load_credential_backend(store_mode="auto", file_path=mac_store)
    assert not mac_store.exists()


def test_mac_auto_preserves_legacy_read_then_prunes_only_after_success(mac_store):
    explicit, _, _ = storage.load_credential_backend(store_mode="file", file_path=mac_store)
    explicit.set_password("test", "item", "old-value")
    backend, _, _ = storage.load_credential_backend(store_mode="auto", file_path=mac_store)
    assert backend.get_password("test", "item") == "old-value"
    backend.set_password("test", "item", "replacement")
    assert explicit.get_password("test", "item") is None
    restarted, _, _ = storage.load_credential_backend(store_mode="auto", file_path=mac_store)
    assert restarted.get_password("test", "item") == "replacement"
    restarted.delete_password("test", "item")
    assert backend.get_password("test", "item") is None
    assert b"replacement" not in mac_store.read_bytes()


def test_selected_file_and_ephemeral_stores_do_not_probe_keyring(mac_store, monkeypatch):
    monkeypatch.setattr(keyring, "get_keyring", lambda: pytest.fail("unexpected keychain probe"))
    explicit, _, _ = storage.load_credential_backend(store_mode="file", file_path=mac_store)
    explicit.set_password("test", "item", "explicit-value")
    ephemeral, _, _ = storage.load_credential_backend(store_mode="ephemeral", file_path=mac_store)
    ephemeral.set_password("test", "item", "temporary-value")
    assert ephemeral.get_password("test", "item") == "temporary-value"
    ephemeral.delete_password("test", "item")
    assert explicit.get_password("test", "item") == "explicit-value"
    assert b"temporary-value" not in mac_store.read_bytes()


def test_non_mac_headless_auto_keeps_its_existing_file_mode(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(storage, "_keyring_is_unavailable", lambda _: True)
    backend, _, _ = storage.load_credential_backend(store_mode="auto", file_path=tmp_path / "headless.json")
    backend.set_password("test", "item", "headless-value")
    assert backend.get_password("test", "item") == "headless-value"
