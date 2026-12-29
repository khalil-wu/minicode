"""Stage the pinned V1 host for the Linux x64 CI tests and wheel."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile


VERSION = "0.168.0"
# The upstream standalone ELF has no PT_INTERP. Keep its original target in the
# package manifest, and use MiniCode's Linux lookup key for the install path.
VENDOR = "x86_64-unknown-linux-musl"
TARGET = "x86_64-unknown-linux-gnu"
URL = f"https://registry.npmjs.org/@openai/codex/-/codex-{VERSION}-linux-x64.tgz"
ARCHIVE_SHA256 = "de415213cf1ca175f5fb2f24131066f940a3a347dd39d812f3026de55425dc59"
BINARY = "codex-code-mode-host"
LICENSE = Path(__file__).resolve().parents[2] / "backend/agent/code_mode_resources/aarch64-apple-darwin/LICENSE.openai-codex"
FILES = {
    BINARY: "e1a56831a087bfeb1a91d43b7265fd1c38b898396b09ab357dc751d641ad25bd",
    "codex-package.json": "06c760176d7c7f242ca9ef0c44de8699d9aaa462ac17e7f2cabe7d329c511d35",
    LICENSE.name: "aa5e89edcbbd01fc3fb188a527d8bdc0da5812305cab220c84348c14ea427288",
}


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def prepare(root: Path, archive: Path | None = None) -> Path:
    destination = root / TARGET
    if root.is_symlink() or destination.is_symlink() or destination.exists():
        raise FileExistsError(f"Expected a new Code Mode staging directory: {destination}")
    root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root) as temp:
        work = Path(temp)
        if archive is None:
            archive = work / "host.tgz"
            subprocess.run(["curl", "--disable", "--fail", "--silent", "--show-error", "--retry", "2", "--max-time", "180",
                            "--output", str(archive), URL], check=True)
        if digest(archive) != ARCHIVE_SHA256:
            raise ValueError("Code Mode archive identity mismatch")
        output = work / "runtime"
        output.mkdir()
        prefix = f"package/vendor/{VENDOR}/"
        members = {prefix + "bin/" + BINARY: BINARY, prefix + "codex-package.json": "codex-package.json"}
        with tarfile.open(archive, "r|gz") as package:
            for member in package:
                if member.name in members and member.isfile():
                    with package.extractfile(member) as stream, (output / members.pop(member.name)).open("xb") as file:
                        shutil.copyfileobj(stream, file)
                    if not members:
                        break
        shutil.copyfile(LICENSE, output / LICENSE.name)
        if members or any(digest(output / name) != expected for name, expected in FILES.items()):
            raise ValueError("Code Mode package members do not match the pinned host")
        (output / BINARY).chmod(0o755)
        notice = output / "NOTICE.openai-codex"
        notice.write_text("Codex Code Mode host, OpenAI. Apache-2.0.\n"
                          f"Unmodified {VENDOR} executable and package manifest from {URL}\n"
                          "V1 framed JSON over stdio. The package does not specify an exact source commit.\n",
                          encoding="utf-8")
        manifest = {
            "identity": BINARY, "version": VERSION, "target": TARGET, "vendor_target": VENDOR,
            "binary": BINARY, "transport": "v1-stdio", "package": "@openai/codex", "source": URL,
            "archive_sha256": ARCHIVE_SHA256, "files": {**FILES, notice.name: digest(notice)},
        }
        (output / "runtime.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        output.rename(destination)
    return destination


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--archive", type=Path)
    args = parser.parse_args()
    print(prepare(args.root, args.archive))
