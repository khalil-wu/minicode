from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.skills.executor import SkillExecutor
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager
from backend.skills.marketplace import import_local_skill


def _bundle(root: Path, name: str) -> Path:
    root.mkdir(parents=True)
    (root / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: >-\n  Read documents --- safely:\n  preserve exact metadata.\n---\nRead scripts/run.py.\n",
        encoding="utf-8",
    )
    (root / "scripts").mkdir()
    (root / "scripts/run.py").write_text("print('skill')\n", encoding="utf-8")
    (root / "agents").mkdir()
    (root / "agents/openai.yaml").write_text(
        "interface:\n  display_name: Folded Skill\n  default_prompt: Run the workflow\n",
        encoding="utf-8",
    )
    return root


def _catalog(monkeypatch, installed: Path, workspace: Path) -> SkillManager:
    monkeypatch.setattr(
        SkillLoader,
        "_search_dirs",
        lambda loader: [
            ("user", installed),
            ("workspace", loader._project_root / ".minicode/skills"),
        ],
    )
    manager = SkillManager(SkillLoader(workspace))
    manager.discover()
    return manager


def test_local_import_publishes_complete_bundle_and_matching_catalog(tmp_path, monkeypatch):
    from backend.plugins import materializer

    source = _bundle(tmp_path / "source", "folded-skill")
    installed = tmp_path / "installed"
    final = installed / "folded-skill"
    copytree = materializer.shutil.copytree
    observed = []

    def copy_before_publish(src, dst, *args, **kwargs):
        observed.append(final.exists())
        return copytree(src, dst, *args, **kwargs)

    monkeypatch.setattr(materializer.shutil, "copytree", copy_before_publish)
    result = import_local_skill(source, installed)
    manager = _catalog(monkeypatch, installed, tmp_path / "workspace")
    entry = manager.list_all()[0]
    assert observed and not any(observed)
    assert result["installed"] is True
    assert result["skill"]["description"] == entry["description"]
    assert entry["description"] == "Read documents --- safely: preserve exact metadata."
    assert entry["display_name"] == "Folded Skill"
    assert entry["default_prompt"] == "Run the workflow"
    assert (final / "scripts/run.py").read_bytes() == (source / "scripts/run.py").read_bytes()
    assert entry["description"] in SkillExecutor(manager).build_layer1_summary()
    assert manager.load_skill_payload("folded-skill")["content"] == (source / "SKILL.md").read_bytes().decode("utf-8")


@pytest.mark.parametrize("content", [
    "No frontmatter", "---\nname: broken\n---\nBody",
    "---\nname: broken\n  bad: indent\n---\nBody",
    "---\nname: broken\ndescription: {}\n---\nBody",
])
def test_invalid_local_skill_is_not_installed(tmp_path, content):
    source = tmp_path / "source"
    source.mkdir()
    (source / "SKILL.md").write_text(content, encoding="utf-8")
    installed = tmp_path / "installed"
    with pytest.raises(ValueError):
        import_local_skill(source, installed)
    assert not installed.exists()


def test_import_conflict_identifies_the_manifest_skill_and_replaces_only_that_bundle(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.api import _state
    from backend.api.routes_skills import router
    from backend.skills import marketplace

    installed = tmp_path / "installed"
    unrelated = _bundle(installed / "notes", "notes")
    target = _bundle(installed / "notes-extra", "notes-extra")
    (target / "old.md").write_text("old", encoding="utf-8")
    source = _bundle(tmp_path / "external" / "notes", "notes-extra")
    (source / "scripts/run.py").write_text("new", encoding="utf-8")
    monkeypatch.setattr(marketplace, "USER_SKILLS_DIR", installed)
    manager = _catalog(monkeypatch, installed, tmp_path / "workspace")
    monkeypatch.setattr(_state, "bootstrap", SimpleNamespace(skill_manager=manager))
    app = FastAPI()
    app.include_router(router)
    client = TestClient(app)
    request = {"source_path": str(source)}
    conflict = client.post("/api/skills/import", json=request)
    assert conflict.status_code == 409
    detail = conflict.json()["detail"]
    assert detail["resolution"] == "UPDATE_EXISTING" and detail["skill_name"] == "notes-extra"
    assert (target / "old.md").is_file()
    request["expected_revision"] = detail["revision"]
    result = client.post("/api/skills/import", json=request)
    assert result.status_code == 200
    assert {item["name"] for item in result.json()["skills"]} == {"notes", "notes-extra"}
    assert (target / "scripts/run.py").read_text() == "new"
    assert not (target / "old.md").exists()
    assert (unrelated / "scripts/run.py").read_text() == "print('skill')\n"
    assert client.post("/api/skills/import", json=request).status_code == 409


@pytest.mark.parametrize("mutation", ["source", "target", "renamed", "removed", "during-copy", "failed-rename"])
def test_import_confirmation_preserves_changes_and_rolls_back_failed_activation(tmp_path, monkeypatch, mutation):
    from backend.plugins import materializer

    installed = tmp_path / "installed"
    target = _bundle(installed / "notes", "notes")
    source = _bundle(tmp_path / "source", "notes")
    (target / "local.md").write_text("original", encoding="utf-8")
    with pytest.raises(FileExistsError) as conflict:
        import_local_skill(source, installed)
    revision = conflict.value.revision
    if mutation == "source":
        (source / "scripts/run.py").write_text("changed", encoding="utf-8")
    elif mutation == "target":
        (target / "local.md").write_text("modified", encoding="utf-8")
    elif mutation == "renamed":
        path = source / "SKILL.md"
        path.write_text(path.read_text().replace("name: notes", "name: other"), encoding="utf-8")
    elif mutation == "removed":
        target.rename(tmp_path / "removed")
    elif mutation == "during-copy":
        copytree = materializer.shutil.copytree

        def changing_copy(src, dst, *args, **kwargs):
            result = copytree(src, dst, *args, **kwargs)
            if Path(src) == source:
                (target / "local.md").write_text("modified", encoding="utf-8")
            return result

        monkeypatch.setattr(materializer.shutil, "copytree", changing_copy)
    else:
        replace = Path.replace

        def fail_publication(path, destination):
            if destination == target and path.name.endswith(".activate"):
                raise PermissionError("fixture rename denied")
            return replace(path, destination)

        monkeypatch.setattr(Path, "replace", fail_publication)
    with pytest.raises(PermissionError if mutation == "failed-rename" else FileExistsError):
        import_local_skill(source, installed, expected_revision=revision)
    assert not (installed / "other").exists()
    assert not list(installed.glob(".*.activate")) and not list(installed.glob(".*.backup"))
    if mutation == "removed":
        assert not target.exists()
    else:
        expected = "modified" if mutation in {"target", "during-copy"} else "original"
        assert (target / "local.md").read_text() == expected


def test_import_does_not_offer_to_replace_unrelated_or_overlapping_directories(tmp_path):
    installed = tmp_path / "installed"
    target = installed / "notes"
    target.mkdir(parents=True)
    (target / "local.md").write_text("original", encoding="utf-8")
    source = _bundle(tmp_path / "external", "notes")
    with pytest.raises(ValueError):
        import_local_skill(source, installed)
    (target / "SKILL.md").write_bytes((source / "SKILL.md").read_bytes().replace(b"name: notes", b"name: other"))
    with pytest.raises(ValueError):
        import_local_skill(source, installed)
    (target / "SKILL.md").write_bytes((source / "SKILL.md").read_bytes())
    with pytest.raises(ValueError):
        import_local_skill(target, installed)
    with pytest.raises(ValueError):
        import_local_skill(_bundle(target / "nested", "notes"), installed)
    assert (target / "local.md").read_text() == "original"


def test_new_import_preserves_another_installation_created_during_copy(tmp_path, monkeypatch):
    from backend.plugins import materializer

    installed = tmp_path / "installed"
    target = installed / "notes"
    source = _bundle(tmp_path / "source", "notes")
    copytree = materializer.shutil.copytree

    def concurrent_copy(src, dst, *args, **kwargs):
        result = copytree(src, dst, *args, **kwargs)
        if Path(src) == source:
            _bundle(target, "notes")
            (target / "local.md").write_text("private", encoding="utf-8")
        return result

    monkeypatch.setattr(materializer.shutil, "copytree", concurrent_copy)
    with pytest.raises(materializer.MaterializationError, match="destination already exists"):
        import_local_skill(source, installed)
    assert (target / "local.md").read_text() == "private"


@pytest.mark.asyncio
async def test_ws_install_keeps_catalog_and_notices_with_original_owner(tmp_path, monkeypatch):
    from backend.services import skills_api_service
    from backend.ws.handlers.skills import handle_skills_install

    installed = tmp_path / "installed"
    first, second = tmp_path / "first", tmp_path / "second"
    _bundle(first / ".minicode/skills/only-first", "only-first")
    _bundle(second / ".minicode/skills/only-second", "only-second")
    source = _bundle(tmp_path / "source", "folded-skill")
    manager = _catalog(monkeypatch, installed, first)
    events, payloads = [], []

    async def send_event(event):
        events.append(event)

    async def send_payload(payload, **_kwargs):
        payloads.append(payload)

    session = SimpleNamespace(
        active_conversation_id="first-owner", skill_manager=manager,
        send_event=send_event, send_payload=send_payload,
        resolve_requested_workspace=lambda _: first,
        session_lifecycle=SimpleNamespace(workspace_root=first, current_workspace_root=lambda: first),
    )

    async def install(name):
        assert name == "folded-skill"
        await asyncio.sleep(0)
        session.active_conversation_id = "second-owner"
        manager.set_project_root(second)
        return import_local_skill(source, installed)

    monkeypatch.setattr(skills_api_service, "install_marketplace_skill", install)
    assert await handle_skills_install(session, {"name": "folded-skill"})
    assert payloads[0]["conversation_id"] == "first-owner"
    assert {entry["name"] for entry in payloads[0]["skills"]} == {"only-first", "folded-skill"}
    assert events[0].data["conversation_id"] == "first-owner"
    assert events[-1].data["data"]["conversation_id"] == "first-owner"
    assert events[-1].data["data"]["installed"] is True


@pytest.mark.asyncio
async def test_ws_failed_install_keeps_error_with_original_owner(monkeypatch):
    from backend.services import skills_api_service
    from backend.ws.handlers.skills import handle_skills_install

    events = []

    async def send_event(event):
        events.append(event)

    session = SimpleNamespace(
        active_conversation_id="first-owner", skill_manager=None,
        send_event=send_event,
        resolve_requested_workspace=lambda _: None,
        session_lifecycle=SimpleNamespace(workspace_root=None, current_workspace_root=lambda: None),
    )

    async def install(_name):
        session.active_conversation_id = "second-owner"
        raise ValueError("Invalid SKILL.md")

    monkeypatch.setattr(skills_api_service, "install_marketplace_skill", install)
    assert await handle_skills_install(session, {"name": "broken"})
    assert len(events) == 1
    assert events[0].data["level"] == "error"
    assert events[0].data["data"]["conversation_id"] == "first-owner"
