# Unsigned Windows test installer

Use **Actions → MiniCode Windows unsigned test build → Run workflow** for a
manual test build. Select the intended branch, download the
`minicode-windows-unsigned-test` artifact ZIP and extract it. Compare the
installer's SHA-256 hash with `SHA256SUMS.txt` before running it.

## Build on Windows x64

Use the Python 3.11, Rust 1.95.0, MSVC and native runtime prerequisites in
`.github/workflows/build-windows-unsigned.yml`. Prepare the pinned Codex
source checkout under `.tmp/codex-src` and initialize the VS Code submodule
with LF line endings. Use the Node version in `vendor/vscode/.nvmrc` and
the package manager specified in its `package.json`.

```powershell
git -c core.autocrlf=false -c core.longpaths=true submodule update --init --depth 1 -- vendor/vscode
pnpm --dir vendor/vscode install --frozen-lockfile
cargo fetch --locked --manifest-path desktop/native-execpolicy/Cargo.toml
python -m pip install -e .
npm ci --prefix frontend
npm ci --prefix desktop
npm --prefix desktop run dist:win:unsigned
Get-FileHash desktop/release-unsigned/*.exe -Algorithm SHA256
```

## Distribution and updates

The output is in `desktop/release-unsigned/`. The test configuration removes
the update provider and includes the `UNSIGNED_TEST_BUILD` marker. The app
skips updater initialization even when an update feed is configured in the
environment. Install subsequent test builds manually.

The manual workflow uploads only the installer and checksums to Actions
artifacts for 14 days. The separate release workflow retains its existing
signing options, update metadata and `UNSIGNED_BUILD` policy.

Windows SmartScreen may warn about unsigned software. Keep system protections
enabled. Checksums can detect corruption. They cannot establish publisher
identity if the installer and checksum were both replaced.
