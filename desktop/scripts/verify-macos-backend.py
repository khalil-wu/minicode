"""Check the build host's external Python for the macOS desktop sidecar."""

import sys
from importlib import metadata
from pathlib import Path

try:
    import tomllib
except ModuleNotFoundError:
    raise SystemExit("The MiniCode backend needs Python 3.11 or later. Set MINICODE_PYTHON.") from None

try:
    from packaging.requirements import Requirement
    from packaging.specifiers import SpecifierSet
except ModuleNotFoundError:
    raise SystemExit("Missing packaging. Set MINICODE_PYTHON to an environment with the project dependencies.") from None


def dependency_errors(project):
    required = project["requires-python"]
    version = ".".join(map(str, sys.version_info[:3]))
    errors = []
    if version not in SpecifierSet(required):
        errors.append(f"Python {required} (found {version})")
    for spec in project["dependencies"]:
        requirement = Requirement(spec)
        if requirement.marker and not requirement.marker.evaluate():
            continue
        try:
            installed = metadata.version(requirement.name)
        except metadata.PackageNotFoundError:
            errors.append(f"{requirement} (missing)")
        else:
            if installed not in requirement.specifier:
                errors.append(f"{requirement} (found {installed})")
    return errors


if __name__ == "__main__":
    with (Path(__file__).resolve().parents[2] / "pyproject.toml").open("rb") as file:
        errors = dependency_errors(tomllib.load(file)["project"])
    if errors:
        raise SystemExit("Set MINICODE_PYTHON to an environment satisfying pyproject.toml.\n" + "\n".join(errors))
