"""Native PTYs on the selected desktop host, with original window ownership."""
from __future__ import annotations

import asyncio
import codecs
from dataclasses import dataclass
import logging
import os
import time
from uuid import uuid4

from backend.runtime_env import default_user_shell, shell_subprocess_env
from backend.subprocesses import terminate_process_tree
from backend.terminal.pty_process import spawn_pty
from backend.terminal.session import TerminalSession
from fastapi import HTTPException

logger = logging.getLogger(__name__)


@dataclass
class _Terminal:
    window_id: str
    record: TerminalSession
    process: object
    reader_task: asyncio.Task | None = None


class NativeTerminals:
    def __init__(self, emit):
        self.emit = emit
        self.sessions: dict[str, _Terminal] = {}
        self.spawn_lock = asyncio.Lock()

    def owned(self, session_id: str, conversation_id: str, window_id: str) -> _Terminal:
        terminal = self.sessions.get(session_id)
        if terminal is None:
            raise HTTPException(404, "remote terminal session is unavailable")
        if terminal.window_id != window_id or terminal.record.conversation_id != conversation_id:
            raise HTTPException(403, "remote terminal belongs to another conversation or window")
        return terminal

    async def spawn(self, cwd: str, conversation_id: str, window_id: str) -> dict:
        async with self.spawn_lock:
            if sum(item.record.is_alive for item in self.sessions.values()) >= 8:
                raise RuntimeError("remote desktop has reached its eight live terminal limit")
            session_id = f"pty-{uuid4().hex}"
            selected = default_user_shell(native_process=True)
            shell = selected["path"]
            if os.name != "nt":
                argv = [shell, "-i"]
            elif selected["name"] == "powershell":
                from backend.terminal.session import _windows_powershell_init_command

                argv = [shell, "-NoLogo", "-NoProfile", "-NoExit", "-Command", _windows_powershell_init_command()]
            else:
                argv = [shell, "/Q", "/K", "chcp 65001 >nul"]
            process = await spawn_pty(argv, cwd=cwd,
                env=shell_subprocess_env(extra={"TERM": "xterm-256color"}, vault_scope=None), resizable=True)
            record = TerminalSession(session_id, cwd=cwd, conversation_id=conversation_id)
            record.update_external_metadata(cwd=cwd, shell=shell, pid=process.pid)
            terminal = _Terminal(window_id, record, process)
            self.sessions[session_id] = terminal
            terminal.reader_task = asyncio.create_task(self._read(terminal), name=f"remote-{session_id}")
            return record.snapshot()

    async def _emit_safe(self, window_id: str, channel: str, payload: dict) -> None:
        try:
            await self.emit(window_id, channel, payload)
        except (ConnectionError, BrokenPipeError, OSError, ValueError, RuntimeError) as exc:
            logger.debug("Remote terminal emit dropped (%s): %s", channel, exc)

    async def _read(self, terminal: _Terminal) -> None:
        record, process = terminal.record, terminal.process

        async def append(data: str) -> None:
            if not data:
                return
            start = record.snapshot(max_chars=0)["output_end_cursor"]
            record.append_external_output(data)
            end = record.snapshot(max_chars=0)["output_end_cursor"]
            await self._emit_safe(terminal.window_id, "minicode:pty:data", {
                "sessionId": record.session_id, "conversationId": record.conversation_id,
                "data": data, "startCursor": start, "endCursor": end,
            })

        async def pump(stream):
            decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
            while data := await stream.read(64 * 1024):
                await append(decoder.decode(data))
            await append(decoder.decode(b"", final=True))

        async with asyncio.TaskGroup() as group:
            group.create_task(pump(process.stdout))
            if process.stderr is not None:
                group.create_task(pump(process.stderr))
        code = await process.wait()
        record.update_external_metadata(is_alive=False, exit_code=code, exited_at=time.time() * 1000)
        await self._emit_safe(terminal.window_id, "minicode:pty:exit", {
            "sessionId": record.session_id, "conversationId": record.conversation_id, "exitCode": code,
            "exitSignal": None, "exitedAt": record.info.exited_at,
        })

    async def kill(self, terminal: _Terminal, *, preserve: bool = False) -> bool:
        try:
            if terminal.record.is_alive:
                reaped = await terminate_process_tree(terminal.process)
                if not reaped:
                    raise RuntimeError(f"remote terminal process tree has not exited: {terminal.process.pid}")
            if terminal.reader_task is not None:
                try:
                    await terminal.reader_task
                except (ConnectionError, BrokenPipeError, OSError, ValueError, RuntimeError) as exc:
                    logger.debug("Remote terminal reader ended with transport error during kill: %s", exc)
        finally:
            if not preserve:
                self.sessions.pop(terminal.record.session_id, None)
        return True

    async def request(self, action: str, args: list, window_id: str):
        if action == "spawn":
            if len(args) < 2:
                raise HTTPException(422, "remote terminal cwd and conversation owner are required")
            cwd, conversation_id = args[0], args[1]
            return await self.spawn(cwd, conversation_id, window_id)
        if action in {"list", "killConversation"}:
            conversation_id = args[0]
            terminals = [item for item in self.sessions.values()
                if item.window_id == window_id and item.record.conversation_id == conversation_id]
            if action == "list":
                return [item.record.snapshot(max_chars=8000) for item in terminals]
            preserve = bool(args[1]) if len(args) > 1 else False
            results = await asyncio.gather(
                *(self.kill(item, preserve=preserve) for item in terminals),
                return_exceptions=True,
            )
            killed = 0
            for result in results:
                if isinstance(result, Exception):
                    logger.warning("Remote terminal cleanup failed for conversation %s: %s", conversation_id, result)
                elif result:
                    killed += 1
            return killed
        conversation_index = {"write": 2, "resize": 3, "snapshot": 2}.get(action, 1)
        terminal = self.owned(args[0], args[conversation_index], window_id)
        if action == "write":
            terminal.process.stdin.write(args[1].encode("utf-8"))
            await terminal.process.stdin.drain()
            return True
        if action == "resize":
            cols, rows = args[1:3]
            max_size = 32767 if os.name == "nt" else 65535
            if any(type(value) is not int or not 1 <= value <= max_size for value in (cols, rows)):
                raise HTTPException(422, f"terminal columns and rows must be integers between 1 and {max_size}")
            return await terminal.process.resize(cols, rows)
        if action == "snapshot":
            return terminal.record.snapshot(max_chars=args[1])
        if action == "clear":
            terminal.record.clear_output()
            return {"cleared": True, "outputCursor": terminal.record.snapshot(max_chars=0)["output_end_cursor"]}
        if action == "ackExit":
            if terminal.record.is_alive:
                return False
            del self.sessions[args[0]]
            return True
        if action == "kill":
            return await self.kill(terminal)
        if action == "restart":
            cwd = terminal.record.info.cwd
            conversation_id = terminal.record.conversation_id
            await self.kill(terminal)
            return await self.spawn(cwd, conversation_id, window_id)
        raise ValueError(f"unknown remote terminal operation: {action}")

    async def release_window(self, window_id: str) -> None:
        results = await asyncio.gather(
            *(self.kill(item) for item in tuple(self.sessions.values()) if item.window_id == window_id),
            return_exceptions=True,
        )
        for result in results:
            if isinstance(result, Exception):
                logger.warning("Remote terminal cleanup failed on window release %s: %s", window_id, result)

    async def close(self) -> None:
        results = await asyncio.gather(
            *(self.kill(item) for item in tuple(self.sessions.values())),
            return_exceptions=True,
        )
        for result in results:
            if isinstance(result, Exception):
                logger.warning("Remote terminal cleanup failed on close: %s", result)
