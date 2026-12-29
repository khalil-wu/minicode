"""HTTP tests for POST /api/workspace/latex/compile request body binding and validation."""
from __future__ import annotations

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock

from fastapi import FastAPI
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
import pytest

from backend.workspace.api import WorkspaceLatexCompileRequest, create_workspace_router
import backend.workspace.latex_compiler as latex_compiler
from backend.workspace.trust import trust_created_task_directory


def _make_app() -> FastAPI:
    app = FastAPI()
    app.include_router(create_workspace_router())
    return app


def test_latex_compile_route_binds_json_body_not_query_param() -> None:
    router = create_workspace_router()
    route = next(
        r for r in router.routes
        if getattr(r, "path", None) == "/api/workspace/latex/compile"
    )
    assert isinstance(route, APIRoute)
    assert route.dependant.body_params, "WorkspaceLatexCompileRequest must bind as a JSON body param"
    assert route.dependant.body_params[0].field_info.annotation is WorkspaceLatexCompileRequest
    query_names = {p.name for p in route.dependant.query_params}
    assert "workspace_root" in query_names
    assert "request" not in query_names

    app = FastAPI()
    app.include_router(router)
    spec = app.openapi()["paths"]["/api/workspace/latex/compile"]["post"]
    param_names = {p["name"] for p in spec.get("parameters", [])}
    assert "workspace_root" in param_names
    assert "request" not in param_names
    assert "application/json" in spec["requestBody"]["content"]


def test_latex_compile_valid_json_body_compiles_and_returns_pdf(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    trust_created_task_directory(tmp_path)
    tex = tmp_path / "paper.tex"
    tex.write_text("\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n", encoding="utf-8")

    monkeypatch.setattr(latex_compiler, "detect_latex_compiler", lambda: ("pdflatex", "/usr/bin/pdflatex"))

    class _FakeProc:
        returncode = 0

        async def communicate(self) -> tuple[bytes, bytes]:
            (tmp_path / "paper.pdf").write_bytes(b"%PDF-1.4\n%%EOF\n")
            return (b"Output written on paper.pdf (1 page).\n", b"")

        def kill(self) -> None:
            pass

        async def wait(self) -> int:
            return 0

    monkeypatch.setattr(
        asyncio,
        "create_subprocess_exec",
        AsyncMock(return_value=_FakeProc()),
    )
    monkeypatch.setattr(
        asyncio,
        "create_subprocess_shell",
        AsyncMock(return_value=_FakeProc()),
    )

    client = TestClient(_make_app())
    response = client.post(
        "/api/workspace/latex/compile",
        params={"workspace_root": str(tmp_path)},
        json={"path": "paper.tex"},
    )
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["ok"] is True
    assert payload["compiler"] == "pdflatex"
    assert payload["pdf_path"] == str((tmp_path / "paper.pdf").resolve())
    assert payload["relative_pdf_path"] == "paper.pdf"
    assert payload["diagnostics"] == []


def test_latex_compile_error_log_and_missing_compiler_return_structured_diagnostics(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    trust_created_task_directory(tmp_path)
    (tmp_path / "broken.tex").write_text("\\documentclass{article}\n\\broken\n", encoding="utf-8")

    monkeypatch.setattr(latex_compiler, "detect_latex_compiler", lambda: ("pdflatex", "/usr/bin/pdflatex"))

    class _FailProc:
        returncode = 1

        async def communicate(self) -> tuple[bytes, bytes]:
            return (b"./broken.tex:2: Undefined control sequence.\n", b"")

        def kill(self) -> None:
            pass

        async def wait(self) -> int:
            return 1

    monkeypatch.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=_FailProc()))
    monkeypatch.setattr(asyncio, "create_subprocess_shell", AsyncMock(return_value=_FailProc()))

    client = TestClient(_make_app())
    failed = client.post(
        "/api/workspace/latex/compile",
        params={"workspace_root": str(tmp_path)},
        json={"path": "broken.tex"},
    )
    assert failed.status_code == 200, failed.text
    body = failed.json()
    assert body["ok"] is False
    assert body["pdf_path"] is None
    assert body["diagnostics"] == [{
        "file": "./broken.tex",
        "line": 2,
        "severity": "error",
        "message": "Undefined control sequence.",
    }]

    monkeypatch.setattr(latex_compiler, "detect_latex_compiler", lambda: None)
    missing_compiler = client.post(
        "/api/workspace/latex/compile",
        params={"workspace_root": str(tmp_path)},
        json={"path": "broken.tex"},
    )
    assert missing_compiler.status_code == 200, missing_compiler.text
    mc_body = missing_compiler.json()
    assert mc_body["ok"] is False
    assert mc_body["compiler"] is None
    assert mc_body["diagnostics"] == []
    assert "未检测到" in mc_body["error"]


def test_latex_compile_validation_and_boundary_errors(tmp_path: Path) -> None:
    trust_created_task_directory(tmp_path)
    (tmp_path / "notes.txt").write_text("not tex", encoding="utf-8")
    outside = tmp_path.parent / "outside-latex-check.tex"
    outside.write_text("\\documentclass{article}\n", encoding="utf-8")

    client = TestClient(_make_app())

    empty_path = client.post(
        "/api/workspace/latex/compile",
        params={"workspace_root": str(tmp_path)},
        json={"path": ""},
    )
    assert empty_path.status_code == 422
    locs = [tuple(err["loc"]) for err in empty_path.json()["detail"]]
    assert ("body", "path") in locs
    assert ("query", "request") not in locs

    for bad_path in ("../outside-latex-check.tex", "notes.txt", "missing.tex"):
        resp = client.post(
            "/api/workspace/latex/compile",
            params={"workspace_root": str(tmp_path)},
            json={"path": bad_path},
        )
        assert resp.status_code == 400, f"{bad_path}: {resp.status_code} {resp.text}"


def test_fe001_synctex_source_map_parsing_and_workspace_scoping(tmp_path: Path) -> None:
    import gzip
    from backend.workspace.latex_compiler import parse_synctex_bytes

    ws = tmp_path / "ws"
    sections = ws / "sections"
    sections.mkdir(parents=True)
    main_tex = ws / "main.tex"
    intro_tex = sections / "intro.tex"
    outside_tex = tmp_path / "outside.tex"
    main_tex.write_text("\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n", encoding="utf-8")
    intro_tex.write_text("Intro text\n", encoding="utf-8")
    outside_tex.write_text("Secret outside\n", encoding="utf-8")

    sp = 65536
    raw_synctex = "\n".join([
        "SyncTeX Version:1",
        f"Input:1:{main_tex}",
        f"Input:2:./sections/intro.tex",
        f"Input:3:{outside_tex}",
        "Output:pdf",
        "Magnification:1000",
        "Unit:1",
        "X Offset:0",
        "Y Offset:0",
        "Content:",
        "{1",
        f"[1,12:{72 * sp},{120 * sp}:{400 * sp},{14 * sp},{2 * sp}",
        f"(2,42:{72 * sp},{300 * sp}:{380 * sp},{12 * sp},{2 * sp}",
        f"(3,9:{72 * sp},{400 * sp}:{380 * sp},{12 * sp},{2 * sp}",
        "}1",
    ]).encode("utf-8")

    parsed = parse_synctex_bytes(
        gzip.compress(raw_synctex),
        workspace_root=ws,
        source_dir=ws,
        main_relative_path="main.tex",
    )
    assert parsed is not None
    assert parsed["main_file"] == "main.tex"
    assert parsed["files"] == ["main.tex", "sections/intro.tex"]
    assert "outside.tex" not in " ".join(parsed["files"])
    page1 = parsed["pages"]["1"]
    assert len(page1) == 2
    assert page1[0]["file"] == 0 and page1[0]["line"] == 12
    assert page1[1]["file"] == 1 and page1[1]["line"] == 42


@pytest.mark.asyncio
async def test_fe001_real_pdflatex_compile_emits_synctex_source_map(tmp_path: Path, monkeypatch) -> None:
    from backend.workspace.latex_compiler import compile_latex_file, detect_latex_compiler

    if detect_latex_compiler(preferred_compiler="texlive", preferred_engine="pdflatex") is None:
        pytest.skip("Host pdflatex not installed")

    monkeypatch.setenv("MINICODE_LATEX_COMPILER", "pdflatex")
    ws = tmp_path / "latex-ws"
    sub = ws / "sections"
    sub.mkdir(parents=True)
    (sub / "chapter.tex").write_text("Chapter body line one.\n", encoding="utf-8")
    (ws / "paper.tex").write_text(
        "\\documentclass{article}\n"
        "\\begin{document}\n"
        "Main line three.\n"
        "\\input{sections/chapter}\n"
        "\\end{document}\n",
        encoding="utf-8",
    )

    res = await compile_latex_file(ws, "paper.tex")
    assert res["ok"] is True, res
    assert res.get("compile_id")
    source_map = res.get("source_map")
    assert source_map is not None
    assert "paper.tex" in source_map["files"]
    assert "sections/chapter.tex" in source_map["files"]
    assert len(source_map["pages"].get("1", [])) > 0
