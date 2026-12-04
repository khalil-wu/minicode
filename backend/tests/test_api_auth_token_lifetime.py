"""Signed asset tokens carry a bounded lifetime, not just an unexpired stamp."""

from urllib.parse import urlencode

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
