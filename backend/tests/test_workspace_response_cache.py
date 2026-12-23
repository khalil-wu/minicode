"""The Electron HTTP cache stores the full request URL, including live chat ids."""
from fastapi import FastAPI, Response
from fastapi.testclient import TestClient
import pytest

from backend.api.auth import RUNTIME_TOKEN_ENV
from backend.main import _api_v1_path_alias


@pytest.fixture
def workspace_client(monkeypatch):
    monkeypatch.setenv(RUNTIME_TOKEN_ENV, "workspace-test")
    app = FastAPI()
    app.middleware("http")(_api_v1_path_alias)

    @app.get("/api/{path:path}")
    def read(path: str):
        return Response(path, status_code=404 if path.endswith("missing") else 200,
                        headers={"Cache-Control": "public, max-age=30"})

    with TestClient(app, headers={"X-MiniCode-Token": "workspace-test"}) as client:
        yield client


@pytest.mark.parametrize("prefix", ["/api", "/api/v1"])
def test_owner_reads_never_leave_cached_urls(workspace_client, prefix):
    for route in ("git/worktree", "tree", "local-environment", "missing"):
        for key in ("conversation_id", "session_id"):
            path = f"workspace/{route}"
            response = workspace_client.get(f"{prefix}/{path}", params={key: "live-owner"})
            assert response.status_code == (404 if route == "missing" else 200)
            assert response.text == path
            assert response.headers["cache-control"] == "no-store"
    denied = workspace_client.get(f"{prefix}/workspace/tree?conversation_id=live-owner",
                                  headers={"X-MiniCode-Token": "invalid"})
    assert denied.status_code == 401
    assert denied.headers["cache-control"] == "no-store"


def test_other_cache_policies_survive(workspace_client):
    for path in ("/api/workspace/tree?workspace_root=demo", "/api/v1/status?session_id=example"):
        response = workspace_client.get(path)
        assert response.status_code == 200
        assert response.headers["cache-control"] == "public, max-age=30"
