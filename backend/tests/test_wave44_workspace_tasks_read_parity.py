from __future__ import annotations

from pathlib import Path
from fastapi import HTTPException
import pytest

from backend.workspace.service import WorkspaceService


def test_vscode_tasks_json_read_allowed_but_write_delete_and_other_vscode_files_blocked(tmp_path: Path):
    vscode_dir = tmp_path / ".vscode"
    vscode_dir.mkdir()
    tasks_file = vscode_dir / "tasks.json"
    tasks_file.write_text('{"version": "2.0.0", "tasks": [{"label": "build", "command": "echo ok"}]}', encoding="utf-8")
    settings_file = vscode_dir / "settings.json"
    settings_file.write_text('{"editor.tabSize": 2}', encoding="utf-8")

    service = WorkspaceService(lambda: tmp_path)

    # E09: reading .vscode/tasks.json succeeds so workspace task discovery works.
    read_result = service.read_file(".vscode/tasks.json")
    assert '"label": "build"' in read_result.content

    # Mutating .vscode/tasks.json remains denied by the editor safety gate.
    with pytest.raises(HTTPException) as write_exc:
        service.write_file(".vscode/tasks.json", "{}")
    assert write_exc.value.status_code == 403

    with pytest.raises(HTTPException) as delete_exc:
        service.delete_path(".vscode/tasks.json", False)
    assert delete_exc.value.status_code == 403

    with pytest.raises(HTTPException) as rename_exc:
        service.rename_path(".vscode/tasks.json", ".vscode/tasks.bak.json")
    assert rename_exc.value.status_code == 403

    # Other files inside .vscode remain denied even for reads.
    with pytest.raises(HTTPException) as settings_exc:
        service.read_file(".vscode/settings.json")
    assert settings_exc.value.status_code == 403


def test_vscode_tasks_json_symlink_escape_is_blocked(tmp_path: Path):
    outside_secret = tmp_path.parent / "outside-secret.json"
    outside_secret.write_text('{"token": "secret"}', encoding="utf-8")
    vscode_dir = tmp_path / ".vscode"
    vscode_dir.mkdir()
    tasks_link = vscode_dir / "tasks.json"
    tasks_link.symlink_to(outside_secret)

    service = WorkspaceService(lambda: tmp_path)
    with pytest.raises(HTTPException) as exc:
        service.read_file(".vscode/tasks.json")
    assert exc.value.status_code in (400, 403)
