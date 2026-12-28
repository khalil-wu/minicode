from __future__ import annotations

import asyncio
import base64
import json
from io import BytesIO
from pathlib import Path

import httpx
import pytest
from PIL import Image, ImageDraw

from backend.config import LLMSettings
from backend.llm.openai_adapter import OpenAIAdapter
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.sandbox import SandboxPolicy
from backend.services import pet_hatch_service
from backend.skills.manager import SkillManager
from backend.tools import image_generation_tool


def image_bytes(color: str) -> bytes:
    output = BytesIO()
    Image.new("RGB", (32, 32), color).save(output, format="PNG")
    return output.getvalue()


def test_hatch_preparation_matches_the_new_conversation_provider_rule(monkeypatch):
    from types import SimpleNamespace
    from fastapi import Response
    from backend.api import routes_pets
    calls = []
    session = SimpleNamespace(provider="custom", active_conversation_id="", _model_override_active=True)
    monkeypatch.setattr(routes_pets._state, "ws_manager", SimpleNamespace(get_session=lambda value: session if value == "actual-session" else None))
    monkeypatch.setattr(routes_pets._state, "bootstrap", SimpleNamespace(skill_manager=object()))
    async def prepare(_manager, **kwargs): calls.append(kwargs); return {}
    monkeypatch.setattr(routes_pets, "prepare_hatch_pet", prepare)
    asyncio.run(routes_pets.prepare_pet_api(Response(), "actual-session"))
    session.active_conversation_id = "existing-conversation"
    asyncio.run(routes_pets.prepare_pet_api(Response(), "actual-session"))
    assert calls == [{"provider": "custom"}, {"provider": None}]


def test_image_references_are_attached_to_one_real_edit_request():
    calls = []
    blue, red = image_bytes("blue"), image_bytes("red")

    async def respond(request):
        calls.append(request)
        body = await request.aread()
        assert request.url.path == "/v1/images/edits"
        assert request.headers["content-type"].startswith("multipart/form-data; boundary=")
        assert body.count(b'name="image[]"') == 2
        assert blue in body and red in body
        assert request.headers["x-tenant"] == "demo"
        return httpx.Response(200, json={"data": [{"b64_json": base64.b64encode(blue).decode()}]})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            adapter = OpenAIAdapter(LLMSettings(api_key="test-key", model="image-model", base_url="https://images.example/v1", default_headers=(("X-Tenant", "demo"),)), http_client=client)
            result = await adapter._generate_images_response("Keep the same pet", input_images=[("base.png", blue, "image/png"), ("guide.png", red, "image/png")])
            assert result.data[0].b64_json == base64.b64encode(blue).decode()
            await adapter.aclose()
    asyncio.run(run())
    assert len(calls) == 1


def test_rejected_reference_edit_never_switches_to_prompt_only_generation():
    calls = []
    async def respond(request):
        calls.append(request.url.path)
        return httpx.Response(400, json={"error": {"message": "Image edits are unsupported"}})
    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            adapter = OpenAIAdapter(LLMSettings(api_key="test-key", model="image-model", base_url="https://images.example/v1"), http_client=client)
            with pytest.raises(httpx.HTTPStatusError):
                await adapter._generate_images_response("Pet", input_images=[("base.png", image_bytes("blue"), "image/png")])
            await adapter.aclose()
    asyncio.run(run())
    assert calls == ["/v1/images/edits"]


def test_image_tool_reads_references_and_saves_new_bytes_without_replacing_user_files(tmp_path, monkeypatch):
    source = tmp_path / "base.png"
    source.write_bytes(image_bytes("red"))
    generated = image_bytes("blue")
    calls = []
    class Adapter:
        def __init__(self, _settings): pass
        async def generate_images(self, prompt, **kwargs):
            calls.append(kwargs)
            return [(base64.b64encode(generated).decode(), "image/png")]
        async def aclose(self): pass
    monkeypatch.setattr(image_generation_tool, "OpenAIAdapter", Adapter)
    tool = image_generation_tool.GenerateImageTool()
    monkeypatch.setattr(tool, "_settings_for_context", lambda _context, **_overrides: {"enabled": True, "api_key": "test", "base_url": "https://images.example/v1", "model": "image-model", "provider": "custom"})
    context = ToolExecutionContext(permission=PermissionContext(workspace_root=tmp_path), workspace_root=tmp_path,
        sandbox_policy=SandboxPolicy(workspace_root=tmp_path, writable_roots=(tmp_path,)))
    output = tmp_path / "generated.png"
    result = asyncio.run(tool.execute({"prompt": "Pet", "input_images": [str(source)], "output_path": str(output)}, context))
    assert not result.is_error
    assert calls[0]["input_images"] == [("base.png", source.read_bytes(), "image/png")]
    assert output.read_bytes() == generated
    failed = asyncio.run(tool.execute({"prompt": "Pet", "output_path": str(source)}, context))
    assert failed.is_error and "already exists" in failed.content
    assert len(calls) == 1 and source.read_bytes() == image_bytes("red")


def test_create_prepares_and_enables_the_exact_local_bundle_only_on_request(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setattr(pet_hatch_service, "get_image_generation_settings", lambda *_args, **_kwargs: {"enabled": True})
    target = tmp_path / "config" / "skills" / ".bundled" / "hatch-pet" / "SKILL.md"
    assert not target.exists()
    result = asyncio.run(pet_hatch_service.prepare_hatch_pet(SkillManager()))
    assert Path(result["skill"]["path"]) == target
    assert result["skill"]["name"] == "hatch-pet"
    target.write_text(target.read_text(encoding="utf-8") + "\nUser retained note.\n", encoding="utf-8")
    asyncio.run(pet_hatch_service.prepare_hatch_pet(SkillManager()))
    assert target.read_text(encoding="utf-8").endswith("User retained note.\n")
    monkeypatch.setattr(pet_hatch_service, "get_image_generation_settings", lambda *_args, **_kwargs: {"enabled": False, "reason": "Image profile is missing"})
    with pytest.raises(ValueError, match="Image profile is missing"):
        asyncio.run(pet_hatch_service.prepare_hatch_pet(SkillManager()))


def _collect_run_files(run: Path) -> dict[str, bytes]:
    required = [
        "pet_request.json",
        "final/spritesheet-extended.webp",
        "qa/review.json",
        "qa/direction-semantics.json",
        "qa/direction-blind-answer-key.json",
        "qa/direction-blind-validation.json",
    ]
    files = {rel: (run / rel).read_bytes() for rel in required}
    request = json.loads(files["pet_request.json"])
    if isinstance(request.get("chroma_key"), dict) and request["chroma_key"].get("hex"):
        files["qa/chroma-despill-extended.json"] = (run / "qa/chroma-despill-extended.json").read_bytes()
    return files


def test_publish_validates_v2_and_upgrades_existing_pet_atomically(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "config"))
    run = tmp_path / "run"
    (run / "final").mkdir(parents=True)
    (run / "qa").mkdir()
    atlas = Image.new("RGBA", (1536, 2288))
    draw = ImageDraw.Draw(atlas)
    for row, frames in enumerate([7, 8, 8, 4, 5, 8, 6, 6, 6, 8, 8]):
        for column in range(frames):
            x, y = column * 192, row * 208
            draw.ellipse((x + 60, y + 75, x + 130, y + 145), fill=(30, 70, 200, 255))
    atlas.save(run / "final" / "spritesheet-extended.webp", lossless=True)
    import hashlib
    atlas_sha = hashlib.sha256((run / "final" / "spritesheet-extended.webp").read_bytes()).hexdigest()
    request = {"pet_id": "test-pet", "display_name": "Test Pet", "description": "A test fixture", "chroma_key": {"hex": "#00FF00"}}
    (run / "pet_request.json").write_text(json.dumps(request))
    labels = ["000", "022.5", "045", "067.5", "090", "112.5", "135", "157.5", "180", "202.5", "225", "247.5", "270", "292.5", "315", "337.5"]
    for name, data in {"review": {"errors": []}, "chroma-despill-extended": {"ok": True},
            "direction-blind-answer-key": {"atlas_sha256": atlas_sha},
            "direction-blind-validation": {"ok": True, "atlas_sha256": atlas_sha},
            "direction-semantics": {"directions": [{"label": label, "verdict": "pass", "reason": "Fixture only"} for label in labels]}}.items():
        (run / "qa" / f"{name}.json").write_text(json.dumps(data))
    result = pet_hatch_service.publish_hatched_pet(_collect_run_files(run))
    assert result["pet_id"] == "custom:test-pet"
    published = tmp_path / "config" / "pets" / "test-pet"
    assert json.loads((published / "pet.json").read_text())["spriteVersionNumber"] == 2
    assert (published / "spritesheet.webp").read_bytes() == (run / "final" / "spritesheet-extended.webp").read_bytes()
    # Re-publishing/upgrading an existing pet_id (including native_alpha without chroma_key) succeeds atomically.
    upgraded_request = {"pet_id": "test-pet", "display_name": "Test Pet v2", "description": "Upgraded native alpha"}
    (run / "pet_request.json").write_text(json.dumps(upgraded_request))
    (run / "qa" / "chroma-despill-extended.json").unlink()
    republish = pet_hatch_service.publish_hatched_pet(_collect_run_files(run))
    assert republish["pet_id"] == "custom:test-pet"
    assert json.loads((published / "pet.json").read_text())["displayName"] == "Test Pet v2"


def test_skl05_bundled_hatch_pet_fingerprints_refreshes_atomically_and_uses_builtin_scope(tmp_path, monkeypatch):
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack, ConfigRequirements
    from backend.skills.loader import SkillLoader

    config_dir = tmp_path / "config"
    source_bundle = tmp_path / "bundled-src" / "hatch-pet"
    (source_bundle / "scripts").mkdir(parents=True)
    (source_bundle / "SKILL.md").write_text("---\nname: hatch-pet\ndescription: Bundled v1\n---\nBody v1\n", encoding="utf-8")
    (source_bundle / "scripts" / "helper.py").write_text("VERSION = 1\n", encoding="utf-8")

    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(config_dir))
    monkeypatch.setattr(pet_hatch_service, "BUNDLED_HATCH_DIR", source_bundle)
    monkeypatch.setattr(pet_hatch_service, "get_image_generation_settings", lambda *_args, **_kwargs: {"enabled": True})

    result = asyncio.run(pet_hatch_service.prepare_hatch_pet(SkillManager()))
    target_dir = config_dir / "skills" / ".bundled" / "hatch-pet"
    marker = target_dir / ".minicode-bundled-skill.marker"
    assert marker.is_file()
    v1_fingerprint = pet_hatch_service.bundled_skill_fingerprint(source_bundle)
    assert marker.read_text(encoding="utf-8").strip() == v1_fingerprint
    assert Path(result["skill"]["path"]).resolve() == (target_dir / "SKILL.md").resolve()

    # Source upgrade changes fingerprint -> automatic atomic refresh updates target & marker.
    (source_bundle / "SKILL.md").write_text("---\nname: hatch-pet\ndescription: Bundled v2\n---\nBody v2\n", encoding="utf-8")
    (source_bundle / "scripts" / "helper.py").write_text("VERSION = 2\n", encoding="utf-8")
    v2_fingerprint = pet_hatch_service.bundled_skill_fingerprint(source_bundle)
    assert v2_fingerprint != v1_fingerprint
    asyncio.run(pet_hatch_service.prepare_hatch_pet(SkillManager()))
    assert marker.read_text(encoding="utf-8").strip() == v2_fingerprint
    assert "Body v2" in (target_dir / "SKILL.md").read_text(encoding="utf-8")
    assert "VERSION = 2" in (target_dir / "scripts" / "helper.py").read_text(encoding="utf-8")

    # Corrupted/missing SKILL.md triggers repair automatically; force_reinstall overwrites even with matching marker.
    (target_dir / "SKILL.md").unlink()
    asyncio.run(pet_hatch_service.prepare_hatch_pet(SkillManager()))
    assert (target_dir / "SKILL.md").is_file()
    (target_dir / "SKILL.md").write_text("---\nname: hatch-pet\ndescription: Local edit\n---\nLocal edit\n", encoding="utf-8")
    asyncio.run(pet_hatch_service.prepare_hatch_pet(SkillManager(), force_reinstall=True))
    assert "Body v2" in (target_dir / "SKILL.md").read_text(encoding="utf-8")

    # SkillLoader classifies .bundled/hatch-pet as builtin: disabled by skills.bundled.enabled=False,
    # and preserved under strict_plugin_only_customization=["skills"].
    loader = SkillLoader(None)
    loader._config_stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), {}),))
    hatch_meta = next(m for m in loader.discover() if m.name == "hatch-pet")
    assert hatch_meta.source_level == "builtin"

    disabled_loader = SkillLoader(None)
    disabled_loader._config_stack = ConfigLayerStack((
        ConfigLayer(ConfigLayerSource("user"), {"skills": {"bundled": {"enabled": False}}}),
    ))
    assert all(m.name != "hatch-pet" for m in disabled_loader.discover())

    plugin_only_loader = SkillLoader(None)
    plugin_only_loader._config_stack = ConfigLayerStack(
        (ConfigLayer(ConfigLayerSource("user"), {}),),
        requirements=ConfigRequirements(raw={"strict_plugin_only_customization": ["skills"]}),
    )
    assert any(m.name == "hatch-pet" and m.source_level == "builtin" for m in plugin_only_loader.discover())


def _create_valid_v2_run_dir(run: Path, *, pet_id: str = "cli-pet", display_name: str = "CLI Pet") -> str:
    import hashlib

    (run / "final").mkdir(parents=True, exist_ok=True)
    (run / "qa").mkdir(parents=True, exist_ok=True)
    atlas = Image.new("RGBA", (1536, 2288))
    draw = ImageDraw.Draw(atlas)
    for row, frames in enumerate([7, 8, 8, 4, 5, 8, 6, 6, 6, 8, 8]):
        for column in range(frames):
            x, y = column * 192, row * 208
            draw.ellipse((x + 60, y + 75, x + 130, y + 145), fill=(30, 70, 200, 255))
    atlas_path = run / "final" / "spritesheet-extended.webp"
    atlas.save(atlas_path, lossless=True)
    atlas_sha = hashlib.sha256(atlas_path.read_bytes()).hexdigest()
    (run / "pet_request.json").write_text(
        json.dumps({"pet_id": pet_id, "display_name": display_name, "description": "CLI fixture"}),
        encoding="utf-8",
    )
    labels = [
        "000", "022.5", "045", "067.5", "090", "112.5", "135", "157.5",
        "180", "202.5", "225", "247.5", "270", "292.5", "315", "337.5",
    ]
    for name, data in {
        "review": {"errors": []},
        "direction-blind-answer-key": {"atlas_sha256": atlas_sha},
        "direction-blind-validation": {"ok": True, "atlas_sha256": atlas_sha},
        "direction-semantics": {
            "directions": [{"label": label, "verdict": "pass", "reason": "Fixture only"} for label in labels]
        },
    }.items():
        (run / "qa" / f"{name}.json").write_text(json.dumps(data), encoding="utf-8")
    return atlas_sha


def test_publish_pet_cli_validates_and_publishes_standalone(tmp_path):
    import os
    import shutil
    import subprocess
    import sys

    repo_root = Path(__file__).resolve().parents[3]
    bundled_scripts = repo_root / "bundled-skills" / "hatch-pet" / "scripts"
    installed_scripts = tmp_path / "installed-skill" / "scripts"
    installed_scripts.mkdir(parents=True)
    for name in ("publish_pet.py", "validate_atlas.py"):
        shutil.copy2(bundled_scripts / name, installed_scripts / name)

    run = tmp_path / "run"
    _create_valid_v2_run_dir(run, pet_id="cli-pet", display_name="CLI Pet")

    config_dir = tmp_path / "config"
    env = {**os.environ, "MINICODE_CONFIG_DIR": str(config_dir)}
    env.pop("PYTHONPATH", None)

    proc = subprocess.run(
        [sys.executable, str(installed_scripts / "publish_pet.py"), "--run-dir", str(run)],
        env=env,
        cwd=str(tmp_path),
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    receipt = json.loads(proc.stdout)
    assert receipt["ok"] is True
    assert receipt["pet_id"] == "custom:cli-pet"
    published = config_dir / "pets" / "cli-pet"
    assert json.loads((published / "pet.json").read_text(encoding="utf-8"))["spriteVersionNumber"] == 2
    assert (published / "spritesheet.webp").read_bytes() == (run / "final" / "spritesheet-extended.webp").read_bytes()

    # Mismatched atlas SHA must fail without publishing to explicit --pet-dir.
    bad_run = tmp_path / "bad-run"
    _create_valid_v2_run_dir(bad_run, pet_id="bad-pet", display_name="Bad Pet")
    (bad_run / "qa" / "direction-blind-answer-key.json").write_text(
        json.dumps({"atlas_sha256": "0" * 64}),
        encoding="utf-8",
    )
    explicit_pets = tmp_path / "explicit-pets"
    bad_proc = subprocess.run(
        [
            sys.executable,
            str(installed_scripts / "publish_pet.py"),
            "--run-dir",
            str(bad_run),
            "--pet-dir",
            str(explicit_pets),
        ],
        env=env,
        cwd=str(tmp_path),
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert bad_proc.returncode != 0
    assert "SHA-256" in bad_proc.stderr
    assert not (explicit_pets / "bad-pet").exists()

    # Hard blind cardinal failure must fail even if blind-review-resolution attempts an override.
    hard_fail_run = tmp_path / "hard-fail-run"
    atlas_sha = _create_valid_v2_run_dir(hard_fail_run, pet_id="hard-fail-pet", display_name="Hard Fail")
    (hard_fail_run / "qa" / "direction-blind-validation.json").write_text(
        json.dumps({
            "ok": False,
            "atlas_sha256": atlas_sha,
            "pairs": [{"pair": "horizontal-1", "gate": "hard", "A": {"pass": False}, "B": {"pass": True}}],
        }),
        encoding="utf-8",
    )
    (hard_fail_run / "qa" / "blind-review-resolution.json").write_text(
        json.dumps({"severity": "minor", "decision": "accept"}),
        encoding="utf-8",
    )
    hard_proc = subprocess.run(
        [
            sys.executable,
            str(installed_scripts / "publish_pet.py"),
            "--run-dir",
            str(hard_fail_run),
            "--pet-dir",
            str(explicit_pets),
        ],
        env=env,
        cwd=str(tmp_path),
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert hard_proc.returncode != 0
    assert "hard cardinal" in hard_proc.stderr
    assert not (explicit_pets / "hard-fail-pet").exists()


def test_hatch_pet_skill_docs_have_no_stale_hatch_pet_tool_instructions():
    repo_root = Path(__file__).resolve().parents[3]
    skill_root = repo_root / "bundled-skills" / "hatch-pet"
    for rel in ("SKILL.md", "references/hatch-workflow.md"):
        content = (skill_root / rel).read_text(encoding="utf-8")
        assert "`hatch_pet`" not in content, f"Stale hatch_pet tool reference remains in {rel}"
        assert 'action: "runtime"' not in content, f"Stale runtime action remains in {rel}"
        assert 'action: "publish"' not in content, f"Stale publish action remains in {rel}"
        assert "publish_pet.py" in content, f"Missing publish_pet.py reference in {rel}"

