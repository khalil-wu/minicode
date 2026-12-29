"""Exercise the packaged Python consumer and its pinned Code Mode V1 host."""
from __future__ import annotations

import asyncio
from pathlib import Path
import sys


async def check(resources: Path) -> None:
    sys.path.insert(0, str(resources))
    from backend.agent.native_code_host import NativeCodeHostSession, native_host_binary

    binary = native_host_binary().resolve()
    if not binary.is_relative_to(resources / "backend/agent/code_mode_resources"):
        raise RuntimeError("Code Mode resolved a host outside the packaged backend")
    session = NativeCodeHostSession()
    try:
        connection = await session.binding()
        cell = session.cell(invoke=None, notify=None)
        try:
            outcome = await cell.execute(
                code='text("MINICODE_CODE_MODE_OK")', catalog=[], tool_call_id="package-check",
                yield_time_ms=10000, max_output_tokens=64,
            )
            result = outcome.get("Result", {})
            if result.get("error_text") or result.get("content_items") != [
                {"type": "input_text", "text": "MINICODE_CODE_MODE_OK"}
            ]:
                raise RuntimeError("Packaged Code Mode V1 execution did not return the expected text")
        finally:
            await cell.aclose()
    finally:
        await session.aclose()
    if connection.process.returncode != 0:
        raise RuntimeError("Code Mode host did not shut down cleanly")
    print("Packaged Code Mode V1 execution verified")


if __name__ == "__main__":
    asyncio.run(check(Path(sys.argv[1]).resolve(strict=True)))
