from __future__ import annotations

import io
import json
import os
import socket
import subprocess
import tarfile
import threading
import urllib.parse
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

import backend.plugins.materializer as materializer_module
from backend.plugins.materializer import (
    MaterializationError,
    MaterializedSource,
    MarketplaceSource,
    materialize_source,
    parse_marketplace_source,
    recover_materialization_artifacts,
)


def _marketplace_archive(tmp_path: Path) -> Path:
    archive = tmp_path / "marketplace.zip"
    with zipfile.ZipFile(archive, "w") as handle:
        handle.writestr(
            "bundle/.agents/plugins/marketplace.json",
            json.dumps({"name": "demo-market", "plugins": []}),
        )
    return archive


def _replacement_archive(path: Path, marker: str) -> Path:
    with zipfile.ZipFile(path, "w") as handle:
        handle.writestr(
            "bundle/.agents/plugins/marketplace.json",
            json.dumps({"name": "demo-market", "plugins": []}),
        )
        handle.writestr("bundle/marker.txt", marker)
    return path


def test_source_parser_matches_codex_git_and_archive_forms() -> None:
    assert parse_marketplace_source("owner/repo@main").ref == "main"
    assert parse_marketplace_source("owner/repo@main").locator.endswith("owner/repo.git")
    assert parse_marketplace_source("https://example.test/catalog.zip").kind == "url"
    assert parse_marketplace_source("npm:@scope/tool@1.2.3").kind == "npm"
    codex_url = parse_marketplace_source(
        {
            "source": "url",
            "url": "https://github.com/example/plugins",
            "path": "plugins/review",
            "ref": "main",
        }
    )
    assert codex_url.kind == "git"
    assert codex_url.subpath == "plugins/review"
    assert parse_marketplace_source(codex_url.to_dict()).subpath == "plugins/review"
    with pytest.raises(MaterializationError):
        parse_marketplace_source("file:///etc/passwd")


def test_sparse_git_source_checks_out_requested_paths_and_ref(tmp_path: Path) -> None:
    repo = tmp_path / "repository"
    repo.mkdir()
    subprocess.run(["git", "init", "--initial-branch=main", str(repo)], capture_output=True, check=True)
    for path in ["plugins/review/SKILL.md", "other/unused.txt", ".agents/plugins/marketplace.json"]:
        file = repo / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("selected revision", encoding="utf-8")
    subprocess.run(["git", "-C", str(repo), "add", "."], capture_output=True, check=True)
    subprocess.run(["git", "-C", str(repo), "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "fixture"], capture_output=True, check=True)
    commands: list[list[str]] = []

    def runner(args, **kwargs):
        args = list(args)
        commands.append(args)
        if "clone" in args:
            args[-2] = str(repo)
            # Local temp repo fixture requires overriding production protocol.file.allow=never.
            clone_idx = args.index("clone")
            args = [*args[:clone_idx], "-c", "protocol.file.allow=always", *args[clone_idx:]]
        return subprocess.run(args, capture_output=True, text=True, check=False, **kwargs)

    source = parse_marketplace_source({
        "source": "git", "url": "https://example.test/plugins.git", "ref": "main",
        "sparse_paths": ["plugins/review", ".agents/plugins"],
    })
    result = materialize_source(source, tmp_path / "selected", command_runner=runner)

    assert (result.path / "plugins/review/SKILL.md").read_text() == "selected revision"
    assert (result.path / ".agents/plugins/marketplace.json").is_file()
    assert not (result.path / "other/unused.txt").exists()
    assert parse_marketplace_source(result.source.to_dict()).sparse_paths == source.sparse_paths
    assert any("--no-checkout" in command for command in commands)


@pytest.mark.parametrize(
    "source",
    [
        {"source": "git", "url": "https://example.test/repo.git", "ref": "--upload-pack=evil"},
        {"source": "git", "url": "--upload-pack=evil"},
        {"source": "npm", "package": "--registry=https://evil.test/pkg"},
        {"source": "npm", "package": "@scope/pkg", "version": "--ignore-scripts=false"},
    ],
)
def test_source_parser_rejects_option_injection_components(source) -> None:
    with pytest.raises(MaterializationError, match="must not start"):
        parse_marketplace_source(source)


@pytest.mark.parametrize(
    "locator",
    [
        "http://127.0.0.1/repo.git",
        "https://169.254.169.254/repo.git",
        "ssh://git@10.0.0.1/repo.git",
        "git@localhost:owner/repo.git",
    ],
)
def test_git_materialization_rejects_literal_private_hosts(
    tmp_path: Path,
    locator: str,
) -> None:
    called = False

    def runner(_args, **_kwargs):
        nonlocal called
        called = True
        raise AssertionError("git must not run for a rejected host")

    with pytest.raises(MaterializationError, match="local host|private address"):
        materialize_source(
            MarketplaceSource("git", locator),
            tmp_path / "materialized",
            command_runner=runner,
        )
    assert called is False


@pytest.mark.parametrize(
    "locator",
    [
        "https://user:secret@example.test/repo.git",
        "http://token@example.test/repo.git",
        "ssh://git:secret@example.test/repo.git",
        "https://example.test/repo.git#main",
    ],
)
def test_git_materialization_rejects_embedded_secrets_and_fragments(
    tmp_path: Path,
    locator: str,
) -> None:
    with pytest.raises(MaterializationError, match="credentials|password|fragment"):
        materialize_source(
            MarketplaceSource("git", locator),
            tmp_path / "materialized",
            command_runner=lambda *_args, **_kwargs: None,
        )


def test_git_clone_uses_validated_branch_and_terminates_locator_options(
    tmp_path: Path,
) -> None:
    commands: list[list[str]] = []

    class Result:
        returncode = 0
        stderr = ""

    def runner(args, **_kwargs):
        command = [str(value) for value in args]
        commands.append(command)
        if command[:2] == ["git", "clone"]:
            destination = Path(command[-1])
            destination.mkdir(parents=True, exist_ok=True)
            (destination / "marketplace.json").write_text("{}", encoding="utf-8")
        return Result()

    result = materialize_source(
        MarketplaceSource(
            "git",
            "https://example.test/owner/repo.git",
            ref="feature/safe-ref",
        ),
        tmp_path / "materialized",
        command_runner=runner,
    )

    assert result.path == tmp_path / "materialized"
    clone = next(command for command in commands if "clone" in command)
    branch_index = clone.index("--branch")
    terminator_index = clone.index("--", clone.index("clone") + 1)

    assert clone[branch_index + 1] == "feature/safe-ref"
    assert clone[clone.index("--") + 1] == "https://example.test/owner/repo.git"
    assert terminator_index > branch_index
    assert not any("fetch" in command for command in commands)


@pytest.mark.parametrize("shorthand", ["owner/repo@main", "owner/repo#main", "owner/repo@release/main", "owner/repo#release/main"])
def test_legitimate_ssh_and_github_sources_remain_supported(shorthand: str) -> None:
    github = parse_marketplace_source(shorthand)
    ssh = parse_marketplace_source("git@github.com:owner/repo.git#release")
    ssh_url = parse_marketplace_source("ssh://git@github.com/owner/repo.git#release")

    assert github.locator == "https://github.com/owner/repo.git"
    assert github.ref == ("release/main" if "release/" in shorthand else "main")
    assert ssh.locator == "git@github.com:owner/repo.git"
    assert ssh.ref == "release"
    assert ssh_url.locator == "ssh://git@github.com/owner/repo.git"
    assert ssh_url.ref == "release"


@pytest.fixture
def isolated_git_proxy(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    config = tmp_path / "gitconfig"
    config.write_text("")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(config))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.delenv("GIT_CONFIG_PARAMETERS", raising=False)
    monkeypatch.setenv("GIT_CONFIG_COUNT", "0")
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"):
        monkeypatch.delenv(name, raising=False)
    return config


def test_fake_dns_git_clone_and_pinned_fetch_use_the_bound_proxy(tmp_path, monkeypatch, isolated_git_proxy):
    repository = tmp_path / "source"
    repository.mkdir()
    def git(*args):
        return subprocess.check_output(["git", "-C", str(repository), *args], text=True).strip()
    git("init", "--quiet", "--initial-branch=main")
    (repository / "marker.txt").write_text("pinned revision")
    git("add", ".")
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "-m", "first")
    revision = git("rev-parse", "HEAD")
    (repository / "marker.txt").write_text("latest revision")
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "-am", "second")
    subprocess.run(["git", "clone", "--quiet", "--bare", str(repository), str(tmp_path / "repo.git")], check=True)
    subprocess.run(["git", "--git-dir", str(tmp_path / "repo.git"), "config", "uploadpack.allowReachableSHA1InWant", "true"], check=True)
    requests = []
    class Proxy(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass
        def do_GET(self):
            self.serve_git()
        def do_POST(self):
            self.serve_git()
        def serve_git(self):
            url = urllib.parse.urlsplit(self.path)
            requests.append((self.command, url.hostname, url.path))
            if url.hostname != "catalog.example.test":
                self.send_error(400)
                return
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            env = {**os.environ, "GIT_PROJECT_ROOT": str(tmp_path), "GIT_HTTP_EXPORT_ALL": "1",
                "REQUEST_METHOD": self.command, "PATH_INFO": url.path, "QUERY_STRING": url.query,
                "CONTENT_TYPE": self.headers.get("Content-Type", ""), "CONTENT_LENGTH": str(len(body))}
            result = subprocess.run(["git", "http-backend"], input=body, capture_output=True, env=env, check=True)
            headers, payload = result.stdout.split(b"\r\n\r\n", 1)
            lines = [line.decode().split(":", 1) for line in headers.split(b"\r\n")]
            status = next((int(value.strip().split()[0]) for key, value in lines if key.lower() == "status"), 200)
            self.send_response(status)
            for key, value in lines:
                if key.lower() != "status":
                    self.send_header(key, value.strip())
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        # The effective Git URL-specific proxy overrides the unusable env proxy.
        isolated_git_proxy.write_text(f'[http "http://catalog.example.test/repo.git"]\nproxy = http://127.0.0.1:{server.server_port}\n')
        monkeypatch.setenv("http_proxy", "http://127.0.0.1:1")
        original_dns = socket.getaddrinfo
        monkeypatch.setattr(materializer_module.socket, "getaddrinfo", lambda host, *args, **kwargs:
            [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("198.18.0.4", 80)),
             (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2001:2::4", 80, 0, 0))]
            if host == "catalog.example.test" else original_dns(host, *args, **kwargs))
        result = materialize_source(MarketplaceSource("git", "http://catalog.example.test/repo.git", sha=revision), tmp_path / "installed")
        assert (result.path / "marker.txt").read_text() == "pinned revision"
        assert all(host == "catalog.example.test" for _, host, _ in requests)
        assert sum(method == "POST" and path.endswith("git-upload-pack") for method, _, path in requests) >= 2
    finally:
        server.shutdown()
        server.server_close()
        worker.join(timeout=5)


@pytest.mark.parametrize("addresses", [
    ["127.0.0.1"], ["10.0.0.1"], ["172.16.0.1"], ["192.168.1.1"], ["169.254.169.254"],
    ["fc00::1"], ["::1"], ["0.0.0.0"], ["224.0.0.1"], ["198.18.0.4", "10.0.0.1"],
])
def test_bound_proxy_keeps_private_and_mixed_dns_blocked(monkeypatch, addresses):
    monkeypatch.setattr(materializer_module.socket, "getaddrinfo", lambda *_args, **_kwargs:
        [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, 443)) for address in addresses])
    with pytest.raises(MaterializationError, match="private address"):
        materializer_module._validate_git_locator("https://example.test/repo.git", proxy_dns=True)


@pytest.mark.parametrize("host", ["198.18.0.4", "[2001:2::4]", "127.0.0.1", "10.0.0.1", "localhost", "repo.localhost", "repo.local"])
def test_bound_proxy_does_not_authorize_literal_or_local_targets(host):
    with pytest.raises(MaterializationError, match="private address|local host"):
        materializer_module._validate_git_locator(f"https://{host}/repo.git", proxy_dns=True)


@pytest.mark.parametrize("mode", ["none", "bypass", "wildcard", "direct-config", "direct-remote", "socks5", "ssh", "rewrite"])
def test_proxy_dns_exception_requires_the_effective_remote_dns_route(tmp_path, monkeypatch, isolated_git_proxy, mode):
    locator = "https://example.test/repo.git"
    if mode != "none":
        monkeypatch.setenv("https_proxy", "socks5://127.0.0.1:9" if mode == "socks5" else "http://127.0.0.1:9")
    if mode in {"bypass", "wildcard"}:
        monkeypatch.setenv("no_proxy", "example.test" if mode == "bypass" else "*")
    if mode == "direct-config":
        isolated_git_proxy.write_text('[http "https://example.test/repo.git"]\nproxy =\n')
    if mode == "direct-remote":
        isolated_git_proxy.write_text('[remote "origin"]\nproxy =\n')
    if mode == "ssh":
        locator = "ssh://git@example.test/repo.git"
    if mode == "rewrite":
        isolated_git_proxy.write_text('[url "http://127.0.0.1/"]\ninsteadOf = https://example.test/\n')
    runner = materializer_module._git_proxy_runner(locator)
    assert runner is None
    monkeypatch.setattr(materializer_module.socket, "getaddrinfo", lambda *_args, **_kwargs:
        [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("198.18.0.4", 443))])
    with pytest.raises(MaterializationError, match="private address"):
        materializer_module._validate_git_locator(locator, proxy_dns=runner is not None)


def test_bound_proxy_freezes_route_clears_bypass_and_redacts_credentials(monkeypatch, isolated_git_proxy):
    proxy = "http://fixture-user:fixture-secret@127.0.0.1:9"
    monkeypatch.setenv("https_proxy", proxy)
    monkeypatch.setenv("no_proxy", "unrelated.test")
    runner = materializer_module._git_proxy_runner("https://example.test/repo.git")
    assert runner is not None
    monkeypatch.setenv("https_proxy", "http://127.0.0.1:1")
    monkeypatch.setenv("no_proxy", "*")
    calls = []
    def command(args, **kwargs):
        calls.append((args, kwargs))
        return subprocess.CompletedProcess(args, 1, "", f"Proxy failed: {proxy} fixture-secret")
    monkeypatch.setattr(materializer_module, "_default_command_runner", command)
    with pytest.raises(MaterializationError, match="Proxy failed") as error:
        materializer_module._run_command(runner, ["git", "clone", "--", "https://example.test/repo.git", "target"], timeout_seconds=1)
    assert len(calls) == 1
    args, kwargs = calls[0]
    assert not any("fixture-secret" in arg for arg in args)
    assert "--config-env=http.https://example.test/repo.git.proxy=MINICODE_MARKETPLACE_PROXY" in args
    assert "--config-env=remote.origin.proxy=MINICODE_MARKETPLACE_PROXY" in args
    assert "http.followRedirects=false" in args
    assert kwargs["env"]["MINICODE_MARKETPLACE_PROXY"] == proxy
    assert kwargs["env"]["NO_PROXY"] == kwargs["env"]["no_proxy"] == ""
    assert "fixture-secret" not in str(error.value) and "fixture-user" not in str(error.value)


def test_archive_materialization_is_atomic_and_writes_provenance(tmp_path: Path) -> None:
    archive = _marketplace_archive(tmp_path)
    destination = tmp_path / "materialized"
    result = materialize_source(
        {"source": "file", "path": str(archive)},
        destination,
    )
    assert result.path == destination
    assert (destination / ".agents/plugins/marketplace.json").is_file()
    payload = json.loads(
        (destination / ".marketplace-source.json").read_text(encoding="utf-8")
    )
    assert payload["source"]["source"] == "file"


def test_archive_path_traversal_fails_closed(tmp_path: Path) -> None:
    archive = tmp_path / "evil.zip"
    with zipfile.ZipFile(archive, "w") as handle:
        handle.writestr("../../escape.txt", "no")
    with pytest.raises(MaterializationError, match="escapes"):
        materialize_source(
            {"source": "file", "path": str(archive)},
            tmp_path / "out",
        )


def test_injected_url_transport_can_be_tested_without_network(tmp_path: Path) -> None:
    archive_bytes = io.BytesIO()
    with zipfile.ZipFile(archive_bytes, "w") as handle:
        handle.writestr(
            "marketplace.json",
            json.dumps({"name": "remote", "plugins": []}),
        )
    archive_bytes.seek(0)

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def read(self, size=-1):
            return archive_bytes.read(size)

    result = materialize_source(
        {"source": "url", "url": "https://example.test/catalog.zip"},
        tmp_path / "remote",
        urlopen=lambda *_args, **_kwargs: Response(),
    )
    assert (result.path / "marketplace.json").is_file()


def test_url_content_length_limit_rejects_before_reading_body(tmp_path: Path) -> None:
    class Response:
        headers = {
            "Content-Length": str(
                materializer_module.MAX_MARKETPLACE_ARCHIVE_BYTES + 1
            )
        }
        read_called = False

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def read(self, _size=-1):
            self.read_called = True
            return b""

    response = Response()
    with pytest.raises(MaterializationError, match="exceeds"):
        materialize_source(
            {"source": "url", "url": "https://example.test/catalog.zip"},
            tmp_path / "remote",
            urlopen=lambda *_args, **_kwargs: response,
        )

    assert response.read_called is False


def test_tar_symlink_member_is_rejected(tmp_path: Path) -> None:
    archive = tmp_path / "evil.tgz"
    with tarfile.open(archive, "w:gz") as handle:
        info = tarfile.TarInfo("link")
        info.type = tarfile.SYMTYPE
        info.linkname = "/etc/passwd"
        handle.addfile(info)
    with pytest.raises(MaterializationError, match="regular file"):
        materialize_source(
            {"source": "file", "path": str(archive)},
            tmp_path / "out",
        )


def test_staged_validation_failure_preserves_active_destination(tmp_path: Path) -> None:
    destination = tmp_path / "materialized"
    destination.mkdir()
    (destination / "marker.txt").write_text("known-good", encoding="utf-8")
    archive = _replacement_archive(tmp_path / "replacement.zip", "unvalidated")

    def reject_staged(root: Path) -> None:
        assert (root / "marker.txt").read_text(encoding="utf-8") == "unvalidated"
        raise MaterializationError("staged marketplace is invalid")

    with pytest.raises(MaterializationError, match="staged marketplace is invalid"):
        materialize_source(
            {"source": "file", "path": str(archive)},
            destination,
            validate=reject_staged,
        )

    assert (destination / "marker.txt").read_text(encoding="utf-8") == "known-good"
    assert not list(tmp_path.glob(".marketplace-stage-*"))
    assert not list(tmp_path.glob(".materialized.*.activate"))
    assert not list(tmp_path.glob(".materialized.*.backup"))


def test_activation_callback_failure_restores_previous_destination(tmp_path: Path) -> None:
    destination = tmp_path / "materialized"
    destination.mkdir()
    (destination / "marker.txt").write_text("known-good", encoding="utf-8")
    archive = _replacement_archive(tmp_path / "replacement.zip", "new-snapshot")

    def reject_commit(materialized: MaterializedSource) -> None:
        assert materialized.path == destination
        assert (destination / "marker.txt").read_text(encoding="utf-8") == "new-snapshot"
        raise OSError("registry commit failed")

    with pytest.raises(OSError, match="registry commit failed"):
        materialize_source(
            {"source": "file", "path": str(archive)},
            destination,
            after_activate=reject_commit,
        )

    assert (destination / "marker.txt").read_text(encoding="utf-8") == "known-good"
    assert not (destination / ".marketplace-source.json").exists()
    assert not list(tmp_path.glob(".marketplace-stage-*"))
    assert not list(tmp_path.glob(".materialized.*.activate"))
    assert not list(tmp_path.glob(".materialized.*.backup"))


def test_provenance_failure_never_replaces_active_destination(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    destination = tmp_path / "materialized"
    destination.mkdir()
    (destination / "marker.txt").write_text("known-good", encoding="utf-8")
    archive = _replacement_archive(tmp_path / "replacement.zip", "new-snapshot")

    def fail_provenance(_destination: Path, _materialized: MaterializedSource) -> None:
        raise OSError("simulated provenance failure")

    monkeypatch.setattr(materializer_module, "_write_provenance", fail_provenance)
    with pytest.raises(OSError, match="simulated provenance failure"):
        materialize_source(
            {"source": "file", "path": str(archive)},
            destination,
        )

    assert (destination / "marker.txt").read_text(encoding="utf-8") == "known-good"
    assert not list(tmp_path.glob(".materialized.*.activate"))
    assert not list(tmp_path.glob(".materialized.*.backup"))


def test_activation_rename_failure_restores_previous_destination(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    destination = tmp_path / "materialized"
    destination.mkdir()
    (destination / "marker.txt").write_text("known-good", encoding="utf-8")
    archive = _replacement_archive(tmp_path / "replacement.zip", "new-snapshot")
    original_replace = Path.replace

    def fail_new_root_replace(path: Path, target: Path) -> Path:
        if path.name.endswith(".activate") and Path(target) == destination:
            raise OSError("simulated activation rename failure")
        return original_replace(path, target)

    monkeypatch.setattr(Path, "replace", fail_new_root_replace)
    with pytest.raises(OSError, match="simulated activation rename failure"):
        materialize_source(
            {"source": "file", "path": str(archive)},
            destination,
        )

    assert (destination / "marker.txt").read_text(encoding="utf-8") == "known-good"
    assert not list(tmp_path.glob(".materialized.*.activate"))
    assert not list(tmp_path.glob(".materialized.*.backup"))


def test_interrupted_activation_restores_backup_and_removes_siblings(tmp_path: Path) -> None:
    destination = tmp_path / "materialized"
    backup = tmp_path / ".materialized.0123456789abcdef0123456789abcdef.backup"
    activate = tmp_path / ".materialized.fedcba9876543210fedcba9876543210.activate"
    backup.mkdir()
    activate.mkdir()
    (backup / "marker.txt").write_text("known-good", encoding="utf-8")

    result = recover_materialization_artifacts(destination)

    assert result["restored"] == 1
    assert (destination / "marker.txt").read_text(encoding="utf-8") == "known-good"
    assert not backup.exists()
    assert not activate.exists()


def test_completed_activation_discards_stale_activation_siblings(tmp_path: Path) -> None:
    destination = tmp_path / "materialized"
    backup = tmp_path / ".materialized.0123456789abcdef0123456789abcdef.backup"
    activate = tmp_path / ".materialized.fedcba9876543210fedcba9876543210.activate"
    destination.mkdir()
    backup.mkdir()
    activate.mkdir()
    (destination / "marker.txt").write_text("new", encoding="utf-8")

    result = recover_materialization_artifacts(destination)

    assert result["restored"] == 0
    assert result["removed"] == 2
    assert (destination / "marker.txt").read_text(encoding="utf-8") == "new"
    assert not backup.exists()
    assert not activate.exists()


_ALIAS_MEMBERS = ["bundle/x.", "bundle/x ", "bundle/x\t", "bundle/dir./x", "bundle/x. ."]


@pytest.mark.parametrize("member", _ALIAS_MEMBERS)
def test_shared_member_check_rejects_windows_alias_spellings(member: str) -> None:
    with pytest.raises(MaterializationError, match="trailing dot or space"):
        materializer_module._safe_archive_member(member)


@pytest.mark.parametrize("member", [
    "bundle/x", "bundle/.hidden", "bundle/x.txt", "bundle/a..b", "bundle/x~1", "bundle/my file.md",
    "bundle/con-fig.js", "./bundle/x",
])
def test_shared_member_check_keeps_ordinary_names(member: str) -> None:
    assert materializer_module._safe_archive_member(member).as_posix() == member.removeprefix("./")


@pytest.mark.parametrize("alias", ["bundle/x.", "bundle/x "])
@pytest.mark.parametrize("kind", ["zip", "tar"])
def test_marketplace_archive_alias_cannot_overwrite_sibling(tmp_path: Path, kind: str, alias: str) -> None:
    out = tmp_path / "out"
    if kind == "zip":
        archive = tmp_path / "alias.zip"
        with zipfile.ZipFile(archive, "w") as handle:
            handle.writestr("bundle/x", "original")
            handle.writestr(alias, "replacement")
    else:
        archive = tmp_path / "alias.tar"
        with tarfile.open(archive, "w") as handle:
            for name, data in (("bundle/x", b"original"), (alias, b"replacement")):
                info = tarfile.TarInfo(name)
                info.size = len(data)
                handle.addfile(info, io.BytesIO(data))
    out.mkdir()
    with pytest.raises(MaterializationError, match="trailing dot or space"):
        materializer_module._extract_archive(archive, out)
    original = out / "bundle" / "x"
    assert not original.exists() or original.read_text(encoding="utf-8") == "original"


@pytest.mark.skipif(__import__("os").name != "nt", reason="NTFS name normalization is Windows-only")
def test_windows_really_aliases_trailing_dot_and_space(tmp_path: Path) -> None:
    # Documents why the check exists: Win32 drops the suffix and opens the sibling.
    (tmp_path / "x").write_text("original", encoding="utf-8")
    (tmp_path / "x.").write_text("dot", encoding="utf-8")
    (tmp_path / "x ").write_text("space", encoding="utf-8")
    assert [p.name for p in tmp_path.iterdir()] == ["x"]
    assert (tmp_path / "x").read_text(encoding="utf-8") == "space"
