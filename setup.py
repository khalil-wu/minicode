"""The backend wheel contains an actual platform-specific native executable."""
import hashlib
import json
from pathlib import Path
import shutil
import sysconfig

from setuptools import Distribution, setup
from setuptools.command.build_py import build_py
from wheel.bdist_wheel import bdist_wheel


class NativeBuild(build_py):
    @staticmethod
    def _resolve_target(platform):
        target = {
            "win_amd64": "x86_64-pc-windows-msvc",
            "linux_x86_64": "x86_64-unknown-linux-gnu",
            "linux_aarch64": "aarch64-unknown-linux-gnu",
        }.get(platform)
        if platform.startswith("macosx_"):
            if platform.endswith("_arm64"):
                target = "aarch64-apple-darwin"
            elif platform.endswith("_x86_64"):
                target = "x86_64-apple-darwin"
        if target is None:
            raise RuntimeError(f"No staged native engine target is defined for wheel platform {platform}")
        return target

    def run(self):
        platform = sysconfig.get_platform().replace("-", "_")
        target = self._resolve_target(platform)
        resource_families = ("permissions/resources/execpolicy", "network/resources", "agent/code_mode_resources")
        for resources in resource_families:
            runtime = Path(__file__).parent / "backend" / resources / target
            manifest = json.loads((runtime / "runtime.json").read_text(encoding="utf-8"))
            if manifest["target"] != target:
                raise RuntimeError(f"The staged native engine belongs to a different platform: {runtime}")
            if resources == "agent/code_mode_resources" and manifest["transport"] != "v1-stdio":
                raise RuntimeError(f"The staged Code Mode host does not implement the pinned V1 protocol: {runtime}")
            for name, expected in manifest["files"].items():
                if hashlib.sha256((runtime / name).read_bytes()).hexdigest() != expected:
                    raise RuntimeError(f"Staged native resource changed: {runtime / name}")
        super().run()
        for resources in resource_families:
            packaged_resources = Path(self.build_lib) / "backend" / resources
            if packaged_resources.is_dir():
                for other_target in packaged_resources.iterdir():
                    if other_target.is_dir() and other_target.name != target:
                        shutil.rmtree(other_target)
        public = Path(__file__).parent / "frontend" / "public"
        packaged = Path(self.build_lib) / "backend" / "public"
        for directory in ("apps", "pets"):
            self.copy_tree(str(public / directory), str(packaged / directory))
        self.copy_file(str(public / "theme-boot.js"), str(packaged / "theme-boot.js"))
        (packaged.parent / "public_asset_root.py").write_text(
            '"""Public assets staged into this installed wheel."""\n'
            'from pathlib import Path\n\n'
            'PUBLIC_ASSET_ROOT = Path(__file__).resolve().parent / "public"\n',
            encoding="utf-8",
        )
        bundled_skills_src = Path(__file__).parent / "bundled-skills"
        if bundled_skills_src.is_dir():
            bundled_skills_dst = Path(self.build_lib) / "backend" / "bundled_skills"
            if bundled_skills_dst.exists():
                shutil.rmtree(bundled_skills_dst)
            shutil.copytree(
                bundled_skills_src,
                bundled_skills_dst,
                ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo", ".pytest_cache", "tests"),
            )


class NativeDistribution(Distribution):
    def has_ext_modules(self):
        return True


class NativeWheel(bdist_wheel):
    def get_tag(self):
        # A dot separates compressed wheel tags, including in the platform field.
        return "py3", "none", sysconfig.get_platform().replace("-", "_").replace(".", "_")


setup(distclass=NativeDistribution, cmdclass={"build_py": NativeBuild, "bdist_wheel": NativeWheel})
