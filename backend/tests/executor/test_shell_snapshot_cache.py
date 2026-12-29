from __future__ import annotations

import asyncio
import os
import shutil
from pathlib import Path

import pytest

from backend.workspace.executor_local import (
    CREDENTIAL_MASKING_FALLBACK_WARNING,
    MAX_CACHED_SNAPSHOTS,
    LocalProcessBackend,
    ShellSnapshotCache,
    _ShellSnapshot,
)


@pytest.mark.asyncio
async def test_w11crt07_shell_snapshot_cache_lru_prewarm_retry_and_replay(tmp_path, monkeypatch):
    cwd_uri = tmp_path.resolve().as_uri()
    # 1. 16-slot LRU eviction via real prewarm()
    cache = ShellSnapshotCache(max_entries=MAX_CACHED_SNAPSHOTS, retry_backoff_seconds=0.005)
    shell_path = shutil.which("bash") or "/bin/bash"

    async def fast_capture(req, *, cwd, env, env_policy, sandbox, prewarmed):
        return _ShellSnapshot(
            prewarmed=prewarmed,
            state=f"export SNAP_{req.scope_id}=1\n",
            file_source=False,
            environment={"SNAP": req.scope_id},
        )

    monkeypatch.setattr(cache, "_run_capture", fast_capture)
    for idx in range(MAX_CACHED_SNAPSHOTS + 2):
        task = cache.prewarm(
            {"scopeId": f"scope_{idx}", "shell": {"name": "bash", "path": shell_path}},
            cwd=cwd_uri,
        )
        await task
    assert cache.cached_count() == MAX_CACHED_SNAPSHOTS
    kept_scopes = {key[0] for key in cache._entries.keys()}
    assert "scope_0" not in kept_scopes
    assert "scope_1" not in kept_scopes
    assert f"scope_{MAX_CACHED_SNAPSHOTS + 1}" in kept_scopes
    await cache.aclose()

    # 2. Non-blocking prewarm with 3 retry attempts
    retry_cache = ShellSnapshotCache(retry_backoff_seconds=0.01, max_attempts=3)
    calls = 0

    async def flaky_capture(req, *, cwd, env, env_policy, sandbox, prewarmed):
        nonlocal calls
        calls += 1
        if calls < 3:
            raise RuntimeError(f"transient failure {calls}")
        return _ShellSnapshot(
            prewarmed=prewarmed,
            state="export SNAPSHOT_RETRIED=ok\n",
            file_source=False,
            environment={"SNAPSHOT_RETRIED": "ok"},
        )

    monkeypatch.setattr(retry_cache, "_run_capture", flaky_capture)
    raw_req = {"scopeId": "retry-scope", "shell": {"name": "bash", "path": shell_path}}
    task = retry_cache.prewarm(raw_req, cwd=cwd_uri, env=dict(os.environ))
    snap = await task
    assert calls == 3
    assert snap is not None and snap.prewarmed is True
    assert retry_cache.cached_count() == 1
    await retry_cache.aclose()

    # 3. Real local shell snapshot replay + credential masking warn fallback
    if os.name != "nt" and Path(shell_path).exists():
        process_backend = LocalProcessBackend()
        try:
            proc = await process_backend.start(
                [shell_path, "-lc", "echo SNAP_OK:$MY_BROKERED_SECRET"],
                cwd_uri,
                sandbox=None,
                process_id="snap-proc-1",
                env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "MY_BROKERED_SECRET": "tok_masked_123"},
                tty=False,
                shell_snapshot={
                    "scopeId": "real-replay-scope",
                    "shell": {"name": "bash", "path": shell_path},
                    "credentialMaskingFailureMode": "warn",
                },
            )
            assert proc.process_id == "snap-proc-1"
            await asyncio.wait_for(proc.watch_task, timeout=10)
            stdout = b"".join(c.chunk for c in proc.output if c.stream == "stdout").decode("utf-8", errors="replace")
            assert "SNAP_OK:tok_masked_123" in stdout
            assert process_backend.snapshot_cache.cached_count() >= 1

            # Verify protected credential masking replay + Warn/Fail fallback behavior
            class StubCredentialBroker:
                def apply_to_env(self, env: dict[str, str]) -> None:
                    if "API_TOKEN" in env:
                        env["API_TOKEN"] = "masked_placeholder_tok"

                def brokered_env_keys(self, env: dict[str, str]) -> list[str]:
                    return ["API_TOKEN"] if "API_TOKEN" in env else []

                def restore_brokered_text(self, value: str) -> str:
                    return value.replace("masked_placeholder_tok", "real_secret_val")

                def virtualize_brokered_text(self, text: str, env: dict[str, str]) -> str:
                    return text.replace("real_secret_val", "masked_placeholder_tok")

            broker = StubCredentialBroker()
            masked_proc = await process_backend.start(
                [shell_path, "-lc", "echo MASKED_VAL:$API_TOKEN"],
                cwd_uri,
                sandbox=None,
                process_id="snap-masked-1",
                env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "API_TOKEN": "real_secret_val"},
                tty=False,
                shell_snapshot={
                    "scopeId": "masked-replay-scope",
                    "shell": {"name": "bash", "path": shell_path},
                    "credentialMaskingFailureMode": "warn",
                },
                credential_broker=broker,
            )
            await asyncio.wait_for(masked_proc.watch_task, timeout=10)
            masked_stdout = b"".join(c.chunk for c in masked_proc.output if c.stream == "stdout").decode("utf-8", errors="replace")
            assert "MASKED_VAL:masked_placeholder_tok" in masked_stdout

            # Verify Warn fallback emits CREDENTIAL_MASKING_FALLBACK_WARNING when protected capture fails
            broken_backend = LocalProcessBackend()

            async def always_fail(*_args, **_kwargs):
                raise RuntimeError("capture unavailable")

            monkeypatch.setattr(broken_backend.snapshot_cache, "_run_capture", always_fail)
            try:
                warn_proc = await broken_backend.start(
                    [shell_path, "-lc", "echo FALLBACK_RAN:$API_TOKEN"],
                    cwd_uri,
                    sandbox=None,
                    process_id="snap-warn-1",
                    env={
                        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                        "API_TOKEN": "masked_placeholder_tok",
                    },
                    tty=False,
                    shell_snapshot={
                        "scopeId": "warn-scope",
                        "shell": {"name": "bash", "path": shell_path},
                        "credentialMaskingFailureMode": "warn",
                    },
                    credential_broker=broker,
                )
                await asyncio.wait_for(warn_proc.watch_task, timeout=10)
                stderr = b"".join(c.chunk for c in warn_proc.output if c.stream == "stderr").decode("utf-8", errors="replace")
                stdout2 = b"".join(c.chunk for c in warn_proc.output if c.stream == "stdout").decode("utf-8", errors="replace")
                assert CREDENTIAL_MASKING_FALLBACK_WARNING in stderr
                assert "FALLBACK_RAN:real_secret_val" in stdout2
            finally:
                await broken_backend.close()
        finally:
            await process_backend.close()
