"""Signed asset tokens carry a bounded lifetime, not just an unexpired stamp."""

import base64
import hashlib
import hmac
import json
import logging
from types import SimpleNamespace
from urllib.parse import urlencode

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.requests import Request

from backend.api import auth as api_auth


def _artifact_request(token: str) -> Request:
    query = urlencode({"artifact_id": "a1", "session_id": "s1", "conversation_id": "c1", "asset_token": token})
    return Request({"type": "http", "method": "GET", "path": "/api/artifacts/raw", "headers": [],
                    "query_string": query.encode("ascii")})


def _artifact_token(expires_at: int) -> str:
    signature = api_auth._artifact_asset_token_signature("a1", "s1", "c1", expires_at, "lifetime-secret")
    return f"{expires_at}.{signature}"


def test_signed_token_parts_reject_lifetimes_past_the_ttl(monkeypatch):
    monkeypatch.setattr(api_auth.time, "time", lambda: 1_700_000_000)
    ttl = api_auth.ARTIFACT_ASSET_TOKEN_TTL_SECONDS
    latest = 1_700_000_000 + ttl + api_auth.TOKEN_CLOCK_SKEW_SECONDS
    assert api_auth._signed_token_parts(f"{latest}.sig", ttl) == (latest, "sig")
    assert api_auth._signed_token_parts(f"{latest + 1}.sig", ttl) is None
    assert api_auth._signed_token_parts("1699999999.sig", ttl) is None
    assert api_auth._signed_token_parts("not-a-number.sig", ttl) is None
    assert api_auth._signed_token_parts("1700000100", ttl) is None


def test_artifact_token_with_forged_long_lifetime_is_rejected(monkeypatch):
    monkeypatch.setenv(api_auth.RUNTIME_TOKEN_ENV, "lifetime-secret")
    monkeypatch.setattr(api_auth.time, "time", lambda: 1_700_000_000)
    minted = api_auth._build_artifact_asset_token("a1", "s1", "c1")
    assert api_auth._is_artifact_asset_token_authorized(_artifact_request(minted))
    assert not api_auth._is_artifact_asset_token_authorized(_artifact_request(_artifact_token(1_700_000_000 + 24 * 3600)))


def test_workspace_raw_and_browser_raw_legacy_root_colon_ambiguity_blocked(monkeypatch):
    secret = "colon-secret"
    now = 1_700_000_000
    exp = now + 60
    monkeypatch.setenv(api_auth.RUNTIME_TOKEN_ENV, secret)
    monkeypatch.setattr(api_auth.time, "time", lambda: now)

    # Legacy signature minted for workspace_root="/tmp/a", path="b:c" must NEVER authorize
    # workspace_root="/tmp/a:b", path="c".
    leg_sig = api_auth._workspace_raw_token_signature("b:c", "/tmp/a", exp, secret)
    replay_query = urlencode({"workspace_root": "/tmp/a:b", "path": "c", "raw_token": f"{exp}.{leg_sig}"})
    replay_req = Request({"type": "http", "method": "GET", "path": "/api/workspace/raw", "headers": [],
                          "query_string": replay_query.encode("ascii")})
    assert not api_auth._is_workspace_raw_token_authorized(replay_req)

    # Canonical signature works even for POSIX roots/paths containing colons.
    canon_sig = api_auth._workspace_raw_canonical_signature("c", "/tmp/a:b", exp, secret)
    canon_query = urlencode({"workspace_root": "/tmp/a:b", "path": "c", "raw_token": f"{exp}.{canon_sig}"})
    canon_req = Request({"type": "http", "method": "GET", "path": "/api/workspace/raw", "headers": [],
                         "query_string": canon_query.encode("ascii")})
    assert api_auth._is_workspace_raw_token_authorized(canon_req)

    # Legacy Windows drive-letter roots remain backward compatible.
    win_sig = api_auth._workspace_raw_token_signature("src/app.py", "C:\\repo", exp, secret)
    win_query = urlencode({"workspace_root": "C:\\repo", "path": "src/app.py", "raw_token": f"{exp}.{win_sig}"})
    win_req = Request({"type": "http", "method": "GET", "path": "/api/workspace/raw", "headers": [],
                       "query_string": win_query.encode("ascii")})
    assert api_auth._is_workspace_raw_token_authorized(win_req)

    # Same boundary for browser-raw execution_cwd.
    browser_leg = api_auth._workspace_browser_raw_token_signature("s1", "c1", "/tmp/a", "b:c", exp, secret)
    browser_replay_query = urlencode({
        "session_id": "s1", "conversation_id": "c1", "execution_cwd": "/tmp/a:b", "path": "c",
        "raw_token": f"{exp}.{browser_leg}",
    })
    browser_replay_req = Request({"type": "http", "method": "GET", "path": "/api/workspace/browser-raw", "headers": [],
                                  "query_string": browser_replay_query.encode("ascii")})
    assert not api_auth._is_workspace_browser_raw_token_authorized(browser_replay_req)

    browser_canon = api_auth._workspace_browser_raw_canonical_signature("s1", "c1", "/tmp/a:b", "c", exp, secret)
    browser_canon_query = urlencode({
        "session_id": "s1", "conversation_id": "c1", "execution_cwd": "/tmp/a:b", "path": "c",
        "raw_token": f"{exp}.{browser_canon}",
    })
    browser_canon_req = Request({"type": "http", "method": "GET", "path": "/api/workspace/browser-raw", "headers": [],
                                 "query_string": browser_canon_query.encode("ascii")})
    assert api_auth._is_workspace_browser_raw_token_authorized(browser_canon_req)

    browser_win = api_auth._workspace_browser_raw_token_signature("s1", "c1", "C:\\repo", "sub/a.txt", exp, secret)
    browser_win_query = urlencode({
        "session_id": "s1", "conversation_id": "c1", "execution_cwd": "C:\\repo", "path": "sub/a.txt",
        "raw_token": f"{exp}.{browser_win}",
    })
    browser_win_req = Request({"type": "http", "method": "GET", "path": "/api/workspace/browser-raw", "headers": [],
                               "query_string": browser_win_query.encode("ascii")})
    assert api_auth._is_workspace_browser_raw_token_authorized(browser_win_req)


ASSET_FIXTURE_SECRET = "workspace-asset-fixture-only"
ASSET_FIXTURE_NOW = 1_700_000_000


def _asset_signature(kind, version, params, expires_at):
    path = params[f"{kind}_path"]
    variant = params["variant"]
    if version == 1:
        payload = f"{kind}_asset:v1:{path}:{variant}:{expires_at}"
    else:
        fields = [path, variant, expires_at]
        if version == 3:
            fields.insert(0, params.get("workspace_root", ""))
        payload = json.dumps([f"{kind}_asset:v{version}", *fields], ensure_ascii=False, separators=(",", ":"))
    digest = hmac.new(ASSET_FIXTURE_SECRET.encode(), payload.encode(), hashlib.sha256).digest()
    return f"{expires_at}.{base64.urlsafe_b64encode(digest).decode().rstrip('=')}"


def _asset_params(kind, *, root=None, version=3):
    params = {f"{kind}_path": "/fixture/assets/icon", "variant": "small" if kind == "skill" else "logo"}
    if root is not None:
        params["workspace_root"] = str(root)
    params["asset_token"] = _asset_signature(kind, version, params, ASSET_FIXTURE_NOW + 300)
    return params


def _asset_request(kind, params, *, method="GET", alias=False):
    prefix = "/api/v1" if alias else "/api"
    return Request({"type": "http", "method": method, "path": f"{prefix}/{kind}s/asset",
                    "headers": [], "query_string": urlencode(params).encode("ascii")})


@pytest.mark.parametrize("kind", ["skill", "plugin"])
@pytest.mark.parametrize("method", ["GET", "HEAD"])
def test_asset_v3_binds_exact_workspace_and_resource_fields(monkeypatch, kind, method):
    monkeypatch.setenv(api_auth.RUNTIME_TOKEN_ENV, ASSET_FIXTURE_SECRET)
    monkeypatch.setattr(api_auth.time, "time", lambda: ASSET_FIXTURE_NOW)
    check = getattr(api_auth, f"_is_{kind}_asset_token_authorized")
    params = _asset_params(kind, root="C:\\项目:one")
    params[f"{kind}_path"] = "C:\\bundles\\图标:one"
    params["asset_token"] = _asset_signature(kind, 3, params, ASSET_FIXTURE_NOW + 300)
    assert check(_asset_request(kind, params, method=method, alias=True))
    for name, replacement in (("workspace_root", "C:\\项目:two"), (f"{kind}_path", "/other/icon"),
                              ("variant", "large" if kind == "skill" else "logo-dark")):
        assert not check(_asset_request(kind, {**params, name: replacement}, method=method))
    assert not check(_asset_request(kind, params, method="POST"))


@pytest.mark.parametrize("kind", ["skill", "plugin"])
@pytest.mark.parametrize("version", [1, 2, 3])
@pytest.mark.parametrize("root", [None, ""])
def test_asset_no_workspace_compatibility(monkeypatch, kind, version, root):
    monkeypatch.setenv(api_auth.RUNTIME_TOKEN_ENV, ASSET_FIXTURE_SECRET)
    monkeypatch.setattr(api_auth.time, "time", lambda: ASSET_FIXTURE_NOW)
    check = getattr(api_auth, f"_is_{kind}_asset_token_authorized")
    assert check(_asset_request(kind, _asset_params(kind, root=root, version=version)))


@pytest.mark.parametrize("kind", ["skill", "plugin"])
@pytest.mark.parametrize("version", [1, 2])
def test_asset_legacy_tokens_cannot_authorize_a_workspace(monkeypatch, kind, version):
    monkeypatch.setenv(api_auth.RUNTIME_TOKEN_ENV, ASSET_FIXTURE_SECRET)
    monkeypatch.setattr(api_auth.time, "time", lambda: ASSET_FIXTURE_NOW)
    check = getattr(api_auth, f"_is_{kind}_asset_token_authorized")
    assert not check(_asset_request(kind, _asset_params(kind, root="/owner", version=version)))


@pytest.mark.parametrize("kind", ["skill", "plugin"])
@pytest.mark.parametrize("field", ["workspace_root", "asset_token", "path", "variant"])
def test_asset_signed_query_rejects_duplicate_fields(monkeypatch, kind, field):
    monkeypatch.setenv(api_auth.RUNTIME_TOKEN_ENV, ASSET_FIXTURE_SECRET)
    monkeypatch.setattr(api_auth.time, "time", lambda: ASSET_FIXTURE_NOW)
    check = getattr(api_auth, f"_is_{kind}_asset_token_authorized")
    params = _asset_params(kind, root="", version=2)
    name = f"{kind}_path" if field == "path" else field
    query = [*params.items(), (name, params[name])]
    assert not check(_asset_request(kind, query))


@pytest.fixture
def asset_http_scope(tmp_path, monkeypatch):
    from backend.api import _state, routes_skills
    from backend.main import _api_v1_path_alias

    monkeypatch.setenv(api_auth.RUNTIME_TOKEN_ENV, ASSET_FIXTURE_SECRET)
    monkeypatch.setattr(api_auth.time, "time", lambda: ASSET_FIXTURE_NOW)
    monkeypatch.setattr(logging.getLogger("httpx"), "disabled", True)
    root = tmp_path / "owner:工作区"
    root.mkdir()
    asset = root / "icon.svg"
    content = b'<svg xmlns="http://www.w3.org/2000/svg"><title>owned icon</title></svg>'
    asset.write_bytes(content)
    calls = []
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda value: value == root)
    monkeypatch.setattr(routes_skills, "load_config_layer_stack", lambda cwd=None: SimpleNamespace(cwd=cwd))

    def resolve_plugin(path, variant, *, config_stack=None, workspace_root=None):
        calls.append(("plugin", workspace_root))
        return asset if path == "/fixture/assets/icon" else None

    def snapshot(workspace_root):
        def resolve_skill(path, variant):
            calls.append(("skill", workspace_root))
            return asset if path == "/fixture/assets/icon" else None
        return SimpleNamespace(resolve_asset=resolve_skill)

    monkeypatch.setattr(routes_skills, "resolve_plugin_asset", resolve_plugin)
    monkeypatch.setattr(_state, "bootstrap", SimpleNamespace(skill_manager=SimpleNamespace(snapshot=snapshot)))
    app = FastAPI()
    app.middleware("http")(_api_v1_path_alias)
    app.include_router(routes_skills.router)
    with TestClient(app) as client:
        yield SimpleNamespace(client=client, root=root, content=content, calls=calls)


@pytest.mark.parametrize("kind", ["skill", "plugin"])
@pytest.mark.parametrize("alias", [False, True])
def test_asset_v3_http_reaches_original_resource_owner(asset_http_scope, kind, alias):
    scope = asset_http_scope
    prefix = "/api/v1" if alias else "/api"
    response = scope.client.get(f"{prefix}/{kind}s/asset", params=_asset_params(kind, root=scope.root))
    assert response.status_code == 200
    assert response.content == scope.content
    assert response.headers["content-type"].startswith("image/svg+xml")
    assert scope.calls == [(kind, scope.root)]


@pytest.mark.parametrize("kind", ["skill", "plugin"])
@pytest.mark.parametrize("mutation", ["root", "duplicate root", "duplicate token", "legacy v1", "legacy v2"])
def test_asset_http_rejects_owner_or_query_drift_before_resource_lookup(asset_http_scope, kind, mutation):
    scope = asset_http_scope
    duplicate = mutation.startswith("duplicate")
    version = 1 if mutation == "legacy v1" else 2 if mutation == "legacy v2" or duplicate else 3
    params = _asset_params(kind, root="" if duplicate else scope.root, version=version)
    if mutation == "root":
        params["workspace_root"] = str(scope.root) + "-other"
    query = list(params.items())
    if mutation.startswith("duplicate"):
        name = "workspace_root" if mutation == "duplicate root" else "asset_token"
        query.append((name, params[name]))
    response = scope.client.get(f"/api/{kind}s/asset", params=query)
    assert response.status_code == 401
    assert scope.calls == []


@pytest.mark.parametrize("kind", ["skill", "plugin"])
@pytest.mark.parametrize("version", [1, 2, 3])
def test_asset_http_retains_unscoped_compatibility(asset_http_scope, kind, version):
    scope = asset_http_scope
    response = scope.client.get(f"/api/{kind}s/asset", params=_asset_params(kind, version=version))
    assert response.status_code == 200
    assert response.content == scope.content
    assert scope.calls == [(kind, None)]
