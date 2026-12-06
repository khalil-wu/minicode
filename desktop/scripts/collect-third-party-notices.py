"""Collect the notices shipped by MiniCode's actual installed dependencies."""
from __future__ import annotations

import argparse
from email.parser import Parser
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import subprocess
import sys


NON_NOTICE_SUFFIXES = {".py", ".pyc", ".pyo", ".js", ".cjs", ".mjs", ".ts", ".tsx"}

PLATFORM_TRIPLES = {
    "darwin": ("aarch64-apple-darwin", "x86_64-apple-darwin"),
    "win32": ("x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc"),
    "linux": ("x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"),
}
ALL_KNOWN_TRIPLES = {triple for triples in PLATFORM_TRIPLES.values() for triple in triples}
RUST_CRATE_HEADER_RE = re.compile(
    r"^([A-Za-z0-9][A-Za-z0-9_.-]*)\s+([0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9_.-]*)?)\s+—\s+(.+)$"
)


class LicenseHtmlText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []
        self.ignored = 0

    def handle_starttag(self, tag, attrs):
        if tag in {"script", "style"}:
            self.ignored += 1

    def handle_endtag(self, tag):
        if tag in {"script", "style"}:
            self.ignored -= 1
        if tag in {"p", "div", "pre", "h1", "h2", "h3"}:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.ignored:
            self.parts.append(data)


def notice_file(path: Path) -> bool:
    return path.suffix.casefold() not in NON_NOTICE_SUFFIXES and path.name.casefold().startswith(
        ("license", "licence", "notice", "copying", "copyright", "third_party_notice", "thirdpartynotice")
    )


def normalize_target_platform(target_platform: str | None) -> str:
    if target_platform is None:
        raw = "auto"
    else:
        raw = str(target_platform).strip().lower()
    if raw in {"", "auto"}:
        if sys.platform == "darwin":
            return "darwin"
        if sys.platform.startswith("win"):
            return "win32"
        if sys.platform.startswith("linux"):
            return "linux"
        return "all"
    if raw in {"mac", "macos", "osx", "darwin"}:
        return "darwin"
    if raw in {"win", "windows", "win32"}:
        return "win32"
    if raw in {"linux"}:
        return "linux"
    if raw == "all":
        return "all"
    raise ValueError(f"Unsupported target platform: {target_platform}")


def path_matches_target_platform(file: Path, target_platform: str) -> bool:
    if target_platform == "all":
        return True
    matched_triples = [part for part in file.parts if part in ALL_KNOWN_TRIPLES]
    if not matched_triples:
        return True
    allowed = set(PLATFORM_TRIPLES.get(target_platform, ()))
    return any(triple in allowed for triple in matched_triples)


def python_site_packages_dirs(runtime: Path) -> list[Path]:
    candidates: list[Path] = []
    win_site = runtime / "Lib" / "site-packages"
    if win_site.is_dir():
        candidates.append(win_site)
    lib_dir = runtime / "lib"
    if lib_dir.is_dir():
        for py_dir in sorted(lib_dir.glob("python*")):
            site_dir = py_dir / "site-packages"
            if site_dir.is_dir():
                candidates.append(site_dir)
    # Deduplicate while preserving deterministic order (macOS/Windows case-insensitive FS safe)
    seen: set[Path] = set()
    unique: list[Path] = []
    for candidate in candidates:
        resolved = candidate.resolve()
        if resolved not in seen:
            seen.add(resolved)
            unique.append(candidate)
    return unique


def parse_rust_crate_notices(text: str) -> list[tuple[str, str]] | None:
    lines = text.splitlines()
    entries: list[tuple[str, list[str]]] = []
    current_header: tuple[str, str, str] | None = None
    current_body: list[str] = []
    for line in lines:
        match = RUST_CRATE_HEADER_RE.match(line.strip())
        if match:
            if current_header is not None:
                entries.append((current_header, current_body))
            current_header = (match.group(1), match.group(2), match.group(3).strip())
            current_body = []
        elif current_header is not None:
            current_body.append(line)
        elif line.strip():
            # Non-empty preamble before any crate header means not a pure Rust crate notice file
            return None
    if current_header is not None:
        entries.append((current_header, current_body))
    if len(entries) < 2:
        return None
    result: list[tuple[str, str]] = []
    for (name, version, spdx), body_lines in entries:
        body = "\n".join(body_lines).strip()
        full_body = f"License: {spdx}\n\n{body}" if body else f"License: {spdx}"
        result.append((f"{name} {version}", full_body))
    return result


def notice_text(path: Path) -> str:
    text = path.read_text(encoding="utf-8-sig").strip()
    if path.suffix.casefold() == ".html":
        parser = LicenseHtmlText()
        parser.feed(text)
        text = "".join(parser.parts).strip()
        if path.name == "LICENSES.chromium.html":
            # Electron's bundled Chromium notices contain three damaged canonical
            # lines. Restore their original punctuation from SPDX MPL-1.1,
            # NPL-1.1 and FTL; remove when the upstream notice fixes these lines.
            # https://github.com/spdx/license-list-data/tree/main/text
            for damaged, original in (
                ('the \ufffd[___] License\ufffd', 'the "[___] License"'),
                ('\ufffdMultiple-Licensed\ufffd.  \ufffdMultiple-Licensed\ufffd', '"Multiple-Licensed".  "Multiple-Licensed"'),
                ("Portions of this software are copyright \ufffd <year> The FreeType", "Portions of this software are copyright © <year> The FreeType"),
            ):
                text = text.replace(damaged, original)
    return text


def package_notices(directory: Path) -> list[Path]:
    entries = list(directory.iterdir())
    files = [file for file in entries if file.is_file() and notice_file(file)]
    for folder in entries:
        if folder.name.casefold() == "licenses" and folder.is_dir():
            files.extend(file for file in folder.rglob("*") if file.is_file()
                and "__pycache__" not in file.parts and file.suffix.casefold() not in NON_NOTICE_SUFFIXES)
    return sorted(set(files), key=lambda file: str(file).casefold())


def node_notices(project: Path):
    lock_path = project / "node_modules" / ".package-lock.json"
    if not lock_path.exists():
        return
    lock = json.loads(lock_path.read_text(encoding="utf8"))
    for relative, entry in sorted(lock["packages"].items()):
        if entry.get("dev") or entry.get("link"):
            continue
        directory = project / relative
        # npm's installed lock also lists optional binaries for other hosts;
        # those directories are absent and are not distributed in this app.
        if entry.get("optional") and not directory.is_dir():
            continue
        metadata = json.loads((directory / "package.json").read_text(encoding="utf8"))
        name = f"{metadata['name']} {metadata['version']}"
        license_value = metadata.get("license", entry.get("license", ""))
        if isinstance(license_value, dict):
            license_value = license_value.get("type", "")
        files = package_notices(directory)
        yield name, f"License: {license_value}\n" + "\n\n".join(notice_text(file) for file in files)


def collect_notices(repository: Path, target_platform: str | None = None) -> tuple[str, int]:
    resolved_platform = normalize_target_platform(target_platform)
    sections: list[tuple[str, str]] = []
    for project in (repository / "frontend", repository / "desktop", repository / "desktop/language-services",
                    repository / "backend/official_agents/node"):
        sections.extend(node_notices(project))
    runtime = repository / "desktop/python-runtime"
    if runtime.is_dir():
        for license_name in ("LICENSE.txt", "LICENSE"):
            license_file = runtime / license_name
            if license_file.is_file():
                sections.append(("Python runtime", notice_text(license_file)))
                break
        for site_dir in python_site_packages_dirs(runtime):
            for directory in sorted(site_dir.glob("*.dist-info")):
                metadata_path = directory / "METADATA"
                if not metadata_path.is_file():
                    continue
                metadata = Parser().parsestr(metadata_path.read_text(encoding="utf8"))
                title = f"{metadata['Name']} {metadata['Version']}"
                license_value = metadata.get("License-Expression") or metadata.get("License") or ""
                sections.append((title, f"License: {license_value}\n" + "\n\n".join(notice_text(file) for file in package_notices(directory))))
    electron = repository / "desktop/node_modules/electron/dist"
    for name in ("LICENSE", "LICENSES.chromium.html"):
        file = electron / name
        if file.is_file():
            sections.append((f"Electron / Chromium — {name}", notice_text(file)))
    tracked = subprocess.check_output(["git", "ls-files", "--cached"], cwd=repository, text=True, encoding="utf8")
    rust_crates: dict[str, str] = {}
    for relative in sorted(set(tracked.splitlines())):
        file = Path(relative)
        if any(part in {"tests", "output", ".tmp", "node_modules", "python-runtime"} for part in file.parts) or not notice_file(file):
            continue
        if file.name == "THIRD_PARTY_NOTICES.txt" and file.parent == Path("desktop"):
            continue
        if not path_matches_target_platform(file, resolved_platform):
            continue
        full_path = repository / file
        if not full_path.is_file():
            continue
        raw_text = notice_text(full_path)
        if file.name == "THIRD_PARTY_NOTICES.txt":
            parsed_crates = parse_rust_crate_notices(raw_text)
            if parsed_crates is not None:
                for crate_title, crate_body in parsed_crates:
                    existing = rust_crates.get(crate_title)
                    if existing is None or len(crate_body) > len(existing):
                        rust_crates[crate_title] = crate_body
                continue
        sections.append((f"Bundled resource — {relative}", raw_text))
    for crate_title in sorted(rust_crates):
        sections.append((f"Rust crate — {crate_title}", rust_crates[crate_title]))
    seen: dict[str, str] = {}
    output = ["MiniCode — Open Source Licenses and Third-Party Notices",
        "Collected from the dependency versions and resource notices included in this checkout.\n"]
    for title, text in sections:
        text = text.strip()
        output.extend(["=" * 78, title, "=" * 78])
        if text in seen:
            output.append(f"License text: see the complete notice under {seen[text]}.\n")
        else:
            seen[text] = title
            output.append(text + "\n")
    return "\n".join(output), len(sections)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Collect third-party notices for MiniCode desktop releases.")
    parser.add_argument(
        "--target-platform",
        default="auto",
        choices=("auto", "darwin", "win32", "linux", "all"),
        help="Target platform for filtering platform-specific bundled resource notices (default: auto).",
    )
    parser.add_argument(
        "--output",
        default="",
        help="Destination path (default: desktop/THIRD_PARTY_NOTICES.txt).",
    )
    args = parser.parse_args(argv)
    repository = Path(__file__).resolve().parents[2]
    text, count = collect_notices(repository, target_platform=args.target_platform)
    destination = Path(args.output) if args.output else repository / "desktop/THIRD_PARTY_NOTICES.txt"
    destination.write_text(text, encoding="utf8", newline="\n")
    print(f"Wrote {count} dependency/resource notices ({args.target_platform}) to {destination}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
