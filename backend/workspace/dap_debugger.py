"""Standard Debug Adapter Protocol (DAP) subprocess client and session manager."""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from contextlib import suppress
import json
from pathlib import Path
import sys
import uuid
from typing import Any

_MAX_OUTPUT_CHARS = 32 * 1024
_MAX_SESSIONS = 8


class DapSession:
    """Manages one live DAP subprocess over standard Content-Length stdio frames."""

    def __init__(
        self,
        session_id: str,
        workspace_root: Path,
        *,
        adapter_argv: Sequence[str] | None = None,
    ) -> None:
        self.session_id = session_id
        self.workspace_root = workspace_root.resolve()
        self.adapter_argv = list(
            adapter_argv
            if adapter_argv is not None
            else (sys.executable, str(Path(__file__).with_name("dap_python_adapter.py")))
        )
        self.status: str = "starting"  # starting | running | paused | terminated | error
        self.stop_reason: str = ""
        self.stop_description: str = ""
        self.program: str = ""
        self.exit_code: int | None = None
        self.stack_frames: list[dict[str, Any]] = []
        self.variables: list[dict[str, Any]] = []
        self.breakpoints: dict[str, list[int]] = {}
        self.breakpoint_conditions: dict[str, dict[int, str]] = {}
        self.output: str = ""
        self.error: str = ""

        self._proc: asyncio.subprocess.Process | None = None
        self._reader_task: asyncio.Task[None] | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._state_event = asyncio.Event()
        self._initialized_event = asyncio.Event()
        self._pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self._seq = 1
        self._write_lock = asyncio.Lock()

    def _resolve_workspace_file(self, rel_or_abs: str) -> Path:
        raw = str(rel_or_abs or "").strip()
        if not raw:
            raise ValueError("Path must not be empty")
        candidate = Path(raw)
        resolved = (
            candidate.resolve()
            if candidate.is_absolute()
            else (self.workspace_root / candidate).resolve()
        )
        try:
            resolved.relative_to(self.workspace_root)
        except ValueError as exc:
            raise ValueError(f"Debug path escapes workspace root: {raw}") from exc
        return resolved

    def _to_relative(self, abs_or_rel: str) -> str:
        try:
            resolved = Path(abs_or_rel).resolve()
            return resolved.relative_to(self.workspace_root).as_posix()
        except Exception:
            return str(abs_or_rel)

    def _append_output(self, chunk: str) -> None:
        if not chunk:
            return
        self.output = (self.output + chunk)[-_MAX_OUTPUT_CHARS:]

    async def _send_request(
        self,
        command: str,
        arguments: dict[str, Any] | None = None,
        *,
        timeout: float = 10.0,
    ) -> dict[str, Any]:
        if self._proc is None or self._proc.stdin is None:
            raise RuntimeError("DAP adapter process is not running")
        loop = asyncio.get_running_loop()
        seq = self._seq
        self._seq += 1
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending[seq] = fut
        payload: dict[str, Any] = {
            "seq": seq,
            "type": "request",
            "command": command,
        }
        if arguments is not None:
            payload["arguments"] = arguments
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        frame = f"Content-Length: {len(body)}\r\n\r\n".encode("ascii") + body
        async with self._write_lock:
            self._proc.stdin.write(frame)
            await self._proc.stdin.drain()
        try:
            resp = await asyncio.wait_for(fut, timeout=timeout)
        finally:
            self._pending.pop(seq, None)
        if not resp.get("success", False):
            raise RuntimeError(str(resp.get("message") or f"DAP {command} failed"))
        return resp.get("body") or {}

    async def _refresh_paused_inspection(self) -> None:
        try:
            st = await self._send_request("stackTrace", {"threadId": 1}, timeout=5.0)
            raw_frames = st.get("stackFrames") or []
            frames: list[dict[str, Any]] = []
            for f in raw_frames:
                src_path = str(((f.get("source") or {}).get("path")) or "")
                frames.append(
                    {
                        "id": int(f.get("id") or 0),
                        "name": str(f.get("name") or "<frame>"),
                        "path": self._to_relative(src_path) if src_path else "",
                        "line": int(f.get("line") or 1),
                    }
                )
            self.stack_frames = frames
            if frames:
                scopes = await self._send_request(
                    "scopes", {"frameId": frames[0]["id"]}, timeout=5.0
                )
                first_scope = (scopes.get("scopes") or [None])[0]
                if first_scope and first_scope.get("variablesReference"):
                    vars_body = await self._send_request(
                        "variables",
                        {"variablesReference": int(first_scope["variablesReference"])},
                        timeout=5.0,
                    )
                    self.variables = [
                        {
                            "name": str(v.get("name") or ""),
                            "value": str(v.get("value") or ""),
                            "type": str(v.get("type") or ""),
                            "variablesReference": int(v.get("variablesReference") or 0),
                        }
                        for v in (vars_body.get("variables") or [])
                    ]
                else:
                    self.variables = []
            else:
                self.variables = []
        except Exception as exc:
            self.error = str(exc)
        finally:
            self.status = "paused"
            self._state_event.set()

    async def _read_loop(self) -> None:
        assert self._proc is not None and self._proc.stdout is not None
        reader = self._proc.stdout
        try:
            while True:
                content_length: int | None = None
                while True:
                    line = await reader.readline()
                    if not line:
                        return
                    if line in (b"\r\n", b"\n"):
                        break
                    text = line.decode("ascii", errors="ignore").strip()
                    if text.lower().startswith("content-length:"):
                        content_length = int(text.split(":", 1)[1].strip())
                if not content_length:
                    continue
                raw = await reader.readexactly(content_length)
                msg = json.loads(raw.decode("utf-8"))
                mtype = msg.get("type")
                if mtype == "response":
                    req_seq = int(msg.get("request_seq") or 0)
                    fut = self._pending.get(req_seq)
                    if fut is not None and not fut.done():
                        fut.set_result(msg)
                elif mtype == "event":
                    ev = msg.get("event")
                    body = msg.get("body") or {}
                    if ev == "initialized":
                        self._initialized_event.set()
                    elif ev == "output":
                        self._append_output(str(body.get("output") or ""))
                    elif ev == "stopped":
                        self.stop_reason = str(body.get("reason") or "stopped")
                        self.stop_description = str(body.get("description") or "")
                        asyncio.create_task(self._refresh_paused_inspection())
                    elif ev == "exited":
                        self.exit_code = int(body.get("exitCode") or 0)
                    elif ev in {"terminated", "exited"}:
                        if ev == "terminated":
                            self.status = "terminated"
                            self.stack_frames = []
                            self.variables = []
                            self._state_event.set()
        except asyncio.IncompleteReadError:
            pass
        except Exception as exc:
            self.error = str(exc)
            self.status = "error"
            self._state_event.set()
        finally:
            if self.status not in {"terminated", "error"}:
                self.status = "terminated"
            for fut in self._pending.values():
                if not fut.done():
                    fut.set_exception(RuntimeError("DAP adapter disconnected"))
            self._state_event.set()

    async def _stderr_loop(self) -> None:
        if self._proc is None or self._proc.stderr is None:
            return
        try:
            while True:
                line = await self._proc.stderr.readline()
                if not line:
                    break
                self._append_output(line.decode("utf-8", errors="replace"))
        except Exception:
            pass

    async def launch(
        self,
        *,
        program: str,
        args: Sequence[str] = (),
        breakpoints_by_file: dict[str, Sequence[int]] | None = None,
        conditions_by_file: dict[str, dict[int, str]] | None = None,
        stop_on_entry: bool = False,
    ) -> dict[str, Any]:
        target = self._resolve_workspace_file(program)
        if not target.is_file():
            raise ValueError(f"Program file not found: {self._to_relative(str(target))}")
        self.program = self._to_relative(str(target))

        self._proc = await asyncio.create_subprocess_exec(
            *self.adapter_argv,
            cwd=str(self.workspace_root),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        self._reader_task = asyncio.create_task(self._read_loop())
        self._stderr_task = asyncio.create_task(self._stderr_loop())

        await self._send_request(
            "initialize",
            {
                "clientID": "minicode",
                "adapterID": "minicode-python",
                "linesStartAt1": True,
                "columnsStartAt1": True,
                "pathFormat": "path",
            },
        )
        await asyncio.wait_for(self._initialized_event.wait(), timeout=5.0)
        await self._send_request(
            "launch",
            {
                "program": str(target),
                "args": [str(a) for a in args],
                "cwd": str(self.workspace_root),
                "stopOnEntry": bool(stop_on_entry),
            },
        )
        if breakpoints_by_file:
            for file_path, lines in breakpoints_by_file.items():
                file_conds = (conditions_by_file or {}).get(file_path)
                await self.set_breakpoints(file_path, lines, conditions=file_conds)
        self.status = "running"
        self._state_event.clear()
        await self._send_request("configurationDone", {})
        await self.wait_for_stop_or_exit(timeout=1.0)
        return self.snapshot()

    async def wait_for_stop_or_exit(self, *, timeout: float = 2.0) -> dict[str, Any]:
        if self.status in {"paused", "terminated", "error"}:
            return self.snapshot()
        with suppress(asyncio.TimeoutError):
            await asyncio.wait_for(self._state_event.wait(), timeout=timeout)
        return self.snapshot()

    async def set_breakpoints(
        self,
        file_path: str,
        lines: Sequence[int],
        *,
        conditions: dict[int, str] | None = None,
    ) -> list[dict[str, Any]]:
        resolved = self._resolve_workspace_file(file_path)
        rel = self._to_relative(str(resolved))
        clean_lines = sorted({int(ln) for ln in lines if int(ln) >= 1})
        self.breakpoints[rel] = clean_lines
        clean_conds: dict[int, str] = {}
        if conditions:
            for raw_ln, expr in conditions.items():
                ln = int(raw_ln)
                cond_text = str(expr or "").strip()
                if ln in clean_lines and cond_text:
                    clean_conds[ln] = cond_text
        if clean_conds:
            self.breakpoint_conditions[rel] = clean_conds
        else:
            self.breakpoint_conditions.pop(rel, None)
        payload_bps = [
            {
                "line": ln,
                **({"condition": clean_conds[ln]} if ln in clean_conds else {}),
            }
            for ln in clean_lines
        ]
        body = await self._send_request(
            "setBreakpoints",
            {
                "source": {"path": str(resolved)},
                "breakpoints": payload_bps,
            },
        )
        return list(body.get("breakpoints") or [])

    async def get_frame_variables(self, frame_id: int) -> list[dict[str, Any]]:
        scopes = await self._send_request("scopes", {"frameId": int(frame_id)}, timeout=5.0)
        first_scope = (scopes.get("scopes") or [None])[0]
        if not first_scope or not first_scope.get("variablesReference"):
            return []
        return await self.get_variables(int(first_scope["variablesReference"]))

    async def get_variables(self, variables_reference: int) -> list[dict[str, Any]]:
        vars_body = await self._send_request(
            "variables",
            {"variablesReference": int(variables_reference)},
            timeout=5.0,
        )
        return [
            {
                "name": str(v.get("name") or ""),
                "value": str(v.get("value") or ""),
                "type": str(v.get("type") or ""),
                "variablesReference": int(v.get("variablesReference") or 0),
            }
            for v in (vars_body.get("variables") or [])
        ]

    async def control(self, action: str) -> dict[str, Any]:
        if action not in {"continue", "next", "stepIn", "stepOut", "terminate"}:
            raise ValueError(f"Unsupported DAP action: {action}")
        if action == "terminate":
            with suppress(Exception):
                await self._send_request("terminate", {}, timeout=2.0)
            await self.aclose()
            self.status = "terminated"
            return self.snapshot()
        self.status = "running"
        self.stack_frames = []
        self.variables = []
        self._state_event.clear()
        await self._send_request(action, {"threadId": 1})
        await self.wait_for_stop_or_exit(timeout=1.5)
        return self.snapshot()

    async def evaluate(self, expression: str, *, frame_id: int | None = None) -> dict[str, Any]:
        expr = str(expression or "").strip()
        if not expr:
            raise ValueError("Expression must not be empty")
        if frame_id is None and self.stack_frames:
            frame_id = self.stack_frames[0]["id"]
        body = await self._send_request(
            "evaluate",
            {"expression": expr, "frameId": frame_id, "context": "watch"},
        )
        return {
            "result": str(body.get("result") or ""),
            "type": str(body.get("type") or ""),
        }

    def snapshot(self) -> dict[str, Any]:
        return {
            "session_id": self.session_id,
            "workspace_root": str(self.workspace_root),
            "program": self.program,
            "status": self.status,
            "stop_reason": self.stop_reason,
            "stop_description": self.stop_description,
            "exit_code": self.exit_code,
            "stack_frames": list(self.stack_frames),
            "variables": list(self.variables),
            "breakpoints": {k: list(v) for k, v in self.breakpoints.items()},
            "breakpoint_conditions": {k: dict(v) for k, v in self.breakpoint_conditions.items()},
            "output": self.output,
            "error": self.error,
        }

    async def aclose(self) -> None:
        if self._proc is not None:
            if self._proc.returncode is None:
                with suppress(Exception):
                    await self._send_request("disconnect", {}, timeout=1.0)
                if self._proc.returncode is None:
                    with suppress(ProcessLookupError):
                        self._proc.terminate()
                    try:
                        await asyncio.wait_for(self._proc.wait(), timeout=2.0)
                    except asyncio.TimeoutError:
                        with suppress(ProcessLookupError):
                            self._proc.kill()
        if self._reader_task is not None and not self._reader_task.done():
            self._reader_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._reader_task
        if self._stderr_task is not None and not self._stderr_task.done():
            self._stderr_task.cancel()
            with suppress(asyncio.CancelledError):
                await self._stderr_task
        self.status = "terminated"


class DapSessionManager:
    def __init__(self) -> None:
        self._sessions: dict[str, DapSession] = {}

    async def launch_session(
        self,
        workspace_root: Path,
        *,
        program: str,
        args: Sequence[str] = (),
        breakpoints: dict[str, Sequence[int]] | None = None,
        conditions: dict[str, dict[int, str]] | None = None,
        stop_on_entry: bool = False,
        adapter_argv: Sequence[str] | None = None,
    ) -> dict[str, Any]:
        resolved_root = workspace_root.resolve()
        # Re-launching debugging in the same workspace terminates any prior
        # session owned by that workspace so paused Python child processes
        # never accumulate as zombies.
        stale_same_ws = [
            sid
            for sid, existing in list(self._sessions.items())
            if existing.workspace_root == resolved_root
        ]
        for stale_id in stale_same_ws:
            stale_session = self._sessions.pop(stale_id, None)
            if stale_session is not None:
                with suppress(Exception):
                    await stale_session.aclose()

        while len(self._sessions) >= _MAX_SESSIONS:
            victim_id = next(
                (sid for sid, s in self._sessions.items() if s.status in {"terminated", "error"}),
                next(iter(self._sessions)),
            )
            victim = self._sessions.pop(victim_id)
            await victim.aclose()

        sid = f"dap-{uuid.uuid4().hex[:12]}"
        session = DapSession(sid, resolved_root, adapter_argv=adapter_argv)
        self._sessions[sid] = session
        try:
            return await session.launch(
                program=program,
                args=args,
                breakpoints_by_file=breakpoints,
                conditions_by_file=conditions,
                stop_on_entry=stop_on_entry,
            )
        except Exception:
            self._sessions.pop(sid, None)
            await session.aclose()
            raise

    def get(self, session_id: str) -> DapSession:
        session = self._sessions.get(session_id)
        if session is None:
            raise KeyError(f"Unknown DAP session: {session_id}")
        return session

    def get_for_workspace(self, session_id: str, workspace_root: Path) -> DapSession:
        session = self.get(session_id)
        if session.workspace_root != workspace_root.resolve():
            raise PermissionError(
                f"DAP session {session_id} does not belong to workspace {workspace_root}"
            )
        return session

    async def aclose_all(self) -> None:
        sessions = list(self._sessions.values())
        self._sessions.clear()
        for session in sessions:
            with suppress(Exception):
                await session.aclose()


_MANAGER = DapSessionManager()


def get_dap_session_manager() -> DapSessionManager:
    return _MANAGER
