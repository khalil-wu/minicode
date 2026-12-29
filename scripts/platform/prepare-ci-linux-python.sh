#!/usr/bin/env bash
set -euo pipefail

# These portable builds target Ubuntu 20.04/glibc 2.31. Do not use
# setup-python's newer hosted-runner toolcache inside the baseline container.
arch="$(uname -m)"
case "$arch" in
  x86_64)
    triple="x86_64-unknown-linux-gnu"
    url="https://github.com/astral-sh/python-build-standalone/releases/download/20261013/cpython-3.11.17%2B20261013-x86_64-unknown-linux-gnu-install_only.tar.gz"
    sha256="846bf682e2b67393f2affa5e5c0994e446abc3a7cc5bb699890c36346823644c"
    ;;
  aarch64|arm64)
    triple="aarch64-unknown-linux-gnu"
    url="https://github.com/astral-sh/python-build-standalone/releases/download/20261013/cpython-3.11.17%2B20261013-aarch64-unknown-linux-gnu-install_only.tar.gz"
    sha256="643954c07b04c18e215f812691cd5fa15d924fec1f3a5fdd9c1789484382ac24"
    ;;
  *)
    printf 'Unsupported Linux architecture for portable CI Python: %s\n' "$arch" >&2
    exit 1
    ;;
esac

python_root="$RUNNER_TEMP/minicode-python"
archive="$RUNNER_TEMP/cpython-3.11.17-${triple}.tar.gz"
mkdir -p "$python_root"
attempt=1
max_attempts=5
while true; do
  rm -f "$archive"
  if curl --fail --location --silent --show-error \
    --connect-timeout 30 --max-time 300 \
    "$url" \
    --output "$archive" \
    && printf '%s  %s\n' "$sha256" "$archive" | sha256sum --check -; then
    break
  fi
  if [ "$attempt" -ge "$max_attempts" ]; then
    printf 'Failed to download and verify portable CI Python after %d attempts\n' "$max_attempts" >&2
    exit 1
  fi
  sleep_sec=$((attempt * 5))
  printf 'Download attempt %d/%d failed; retrying in %ds...\n' "$attempt" "$max_attempts" "$sleep_sec" >&2
  sleep "$sleep_sec"
  attempt=$((attempt + 1))
done
tar -xzf "$archive" -C "$python_root"
printf '%s\n' "$python_root/python/bin" >> "$GITHUB_PATH"
"$python_root/python/bin/python3" --version
