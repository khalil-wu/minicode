"""Minimal standard DAP stdio adapter powered by Python's built-in bdb."""

from __future__ import annotations

import bdb
import json
import os
import sys
import sysconfig
import threading
import tokenize
import traceback
from typing import Any


_ADAPTER_FILE = os.path.realpath(__file__)
_MAX_DAP_MESSAGE_BYTES = 16 * 1024 * 1024


def _collect_stdlib_prefixes() -> tuple[str, ...]:
    candidates = [os.path.dirname(bdb.__file__)]
    for key in ("stdlib", "platstdlib"):
        path = sysconfig.get_paths().get(key)
        if path:
            candidates.append(path)
    prefixes: list[str] = []
    for raw in candidates:
        resolved = os.path.realpath(raw)
        if resolved and resolved not in prefixes:
            prefixes.append(resolved)
    return tuple(prefixes)


_STDLIB_PREFIXES = _collect_stdlib_prefixes()


def _safe_int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _safe_repr(value: Any, limit: int = 240) -> str:
    try:
        text = repr(value)
    except Exception as exc:
        text = f"<unrepresentable: {exc}>"
    if len(text) > limit:
        return text[: limit - 3] + "..."
    return text


class _DapStreamRedirector:
    def __init__(self, category: str, emitter) -> None:
        self._category = category
        self._emit = emitter
        self._buf = ""
        self._lock = threading.Lock()

    def write(self, data: str) -> int:
        if not data:
            return 0
        lines_to_emit: list[str] = []
        with self._lock:
            self._buf += data
            while "\n" in self._buf:
                line, self._buf = self._buf.split("\n", 1)
                lines_to_emit.append(line + "\n")
        for line in lines_to_emit:
            self._emit("output", {"category": self._category, "output": line})
        return len(data)

    def flush(self) -> None:
        pending = ""
        with self._lock:
            if self._buf:
                pending = self._buf
                self._buf = ""
        if pending:
            self._emit("output", {"category": self._category, "output": pending})


class _MiniCodeBdb(bdb.Bdb):
    def __init__(self, adapter: "PythonDapAdapter") -> None:
        super().__init__()
        self._adapter = adapter

    def _is_user_frame(self, frame: Any) -> bool:
        raw_name = str(getattr(frame.f_code, "co_filename", "") or "")
        if not raw_name or raw_name.startswith("<"):
            return False
        filename = os.path.realpath(raw_name)
        if filename == _ADAPTER_FILE:
            return False
        if self._adapter.program_path and self.canonic(filename) == self._adapter.program_path:
            return True
        for prefix in _STDLIB_PREFIXES:
            if filename == prefix or filename.startswith(prefix + os.sep):
                return False
        return True

    def set_continue(self) -> None:
        # Keep the trace function installed even when zero breakpoints are set
        # so mid-run DAP `pause` and late `setBreakpoints` requests always take
        # effect on the running target thread instead of being silently ignored.
        self._set_stopinfo(self.botframe, None, -1)

    def user_line(self, frame: Any) -> None:
        if not self._is_user_frame(frame):
            return
        filename = self.canonic(frame.f_code.co_filename)
        if self._adapter.consume_pause_request():
            self._adapter.on_paused(frame, reason="pause", description=f"Paused at {filename}:{frame.f_lineno}")
            return
        hit_break = bool(self.break_here(frame))
        if self._adapter.consume_initial_skip() and not hit_break:
            self.set_continue()
            return
        reason = "breakpoint" if hit_break else self._adapter.stop_reason
        self._adapter.on_paused(frame, reason=reason, description=f"Paused at {filename}:{frame.f_lineno}")

    def user_exception(self, frame: Any, exc_info: Any) -> None:
        if not self._is_user_frame(frame):
            return
        exc_type, exc_val, _ = exc_info
        if exc_type is bdb.BdbQuit:
            return
        # Per DAP specification, only pause on raised (including caught)
        # exceptions when the client explicitly opted into the "raised" filter.
        if not self._adapter.should_break_on_raised_exception():
            return
        self._adapter.on_paused(
            frame,
            reason="exception",
            description=f"{getattr(exc_type, '__name__', 'Exception')}: {exc_val}",
        )


class PythonDapAdapter:
    def __init__(self, stdin_stream, stdout_stream) -> None:
        self._in = stdin_stream
        self._out = stdout_stream
        self._write_lock = threading.Lock()
        self._seq = 1
        self._bdb = _MiniCodeBdb(self)
        self.program_path: str = ""
        self._program_args: list[str] = []
        self._program_cwd: str = os.getcwd()
        self._stop_on_entry: bool = False
        self._initial_skip: bool = False
        self._pause_requested: bool = False
        self.stop_reason: str = "step"
        self._exception_filters: set[str] = set()
        self._resume_event = threading.Event()
        self._state_lock = threading.Lock()
        self._frames_by_id: dict[int, Any] = {}
        self._ordered_frames: list[tuple[int, Any]] = []
        self._next_frame_id = 1
        self._var_refs: dict[int, list[dict[str, Any]]] = {}
        self._var_objects: dict[int, Any] = {}
        self._next_var_ref = 100
        self._target_thread: threading.Thread | None = None
        self._running = True
        self._quitting = False

    def should_break_on_raised_exception(self) -> bool:
        with self._state_lock:
            return "raised" in self._exception_filters

    def should_break_on_uncaught_exception(self) -> bool:
        with self._state_lock:
            return "uncaught" in self._exception_filters

    def consume_initial_skip(self) -> bool:
        with self._state_lock:
            if self._initial_skip:
                self._initial_skip = False
                return True
            return False

    def consume_pause_request(self) -> bool:
        with self._state_lock:
            if self._pause_requested:
                self._pause_requested = False
                self._initial_skip = False
                return True
            return False

    def _reattach_target_trace(self) -> None:
        target = self._target_thread
        if target is None or target.ident is None or not target.is_alive():
            return
        try:
            frame = sys._current_frames().get(target.ident)
            while frame is not None:
                try:
                    if frame.f_trace is None:
                        frame.f_trace = self._bdb.trace_dispatch
                except Exception:
                    pass
                frame = frame.f_back
        except Exception:
            pass

    def send_raw(self, payload: dict[str, Any]) -> None:
        with self._write_lock:
            if "seq" not in payload:
                payload["seq"] = self._seq
                self._seq += 1
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            header = f"Content-Length: {len(body)}\r\n\r\n".encode("ascii")
            self._out.write(header + body)
            self._out.flush()

    def send_event(self, event: str, body: dict[str, Any] | None = None) -> None:
        msg: dict[str, Any] = {
            "type": "event",
            "event": event,
        }
        if body is not None:
            msg["body"] = body
        self.send_raw(msg)

    def send_response(
        self,
        request: dict[str, Any],
        *,
        success: bool = True,
        body: dict[str, Any] | None = None,
        message: str | None = None,
    ) -> None:
        resp: dict[str, Any] = {
            "type": "response",
            "request_seq": request.get("seq", 0),
            "success": success,
            "command": request.get("command", ""),
        }
        if body is not None:
            resp["body"] = body
        if message is not None:
            resp["message"] = message
        self.send_raw(resp)

    def _read_exact(self, size: int) -> bytes | None:
        chunks: list[bytes] = []
        remaining = size
        while remaining > 0:
            chunk = self._in.read(remaining)
            if not chunk:
                return None
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    def read_message(self) -> dict[str, Any] | None:
        while True:
            content_length: int | None = None
            saw_header = False
            while True:
                line = self._in.readline()
                if not line:
                    return None
                if line in (b"\r\n", b"\n"):
                    break
                saw_header = True
                text = line.decode("ascii", errors="ignore").strip()
                if text.lower().startswith("content-length:"):
                    raw_len = text.split(":", 1)[1].strip()
                    try:
                        parsed_len = int(raw_len)
                    except ValueError:
                        content_length = None
                    else:
                        content_length = parsed_len
            if not saw_header:
                continue
            if content_length is None or content_length <= 0 or content_length > _MAX_DAP_MESSAGE_BYTES:
                return None
            raw = self._read_exact(content_length)
            if raw is None:
                return None
            try:
                parsed = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                return {}
            return parsed if isinstance(parsed, dict) else {}

    def on_paused(self, frame: Any, *, reason: str, description: str) -> None:
        if self._quitting:
            self._bdb.set_quit()
            return
        with self._state_lock:
            self._frames_by_id.clear()
            self._ordered_frames.clear()
            self._var_refs.clear()
            self._var_objects.clear()
            cur = frame
            collected: list[Any] = []
            while cur is not None:
                if self._bdb._is_user_frame(cur):
                    collected.append(cur)
                cur = cur.f_back
            if not collected and frame is not None:
                collected.append(frame)
            for f in collected:
                fid = self._next_frame_id
                self._next_frame_id += 1
                self._frames_by_id[fid] = f
                self._ordered_frames.append((fid, f))
            self._resume_event.clear()

        self.send_event(
            "stopped",
            {
                "reason": reason,
                "description": description,
                "threadId": 1,
                "allThreadsStopped": True,
            },
        )
        self._resume_event.wait()
        if self._quitting:
            self._bdb.set_quit()

    def _run_program(self) -> None:
        stdout_redir = _DapStreamRedirector("stdout", self.send_event)
        stderr_redir = _DapStreamRedirector("stderr", self.send_event)
        old_stdout, old_stderr = sys.stdout, sys.stderr
        old_argv = list(sys.argv)
        exit_code = 0
        try:
            sys.stdout = stdout_redir  # type: ignore[assignment]
            sys.stderr = stderr_redir  # type: ignore[assignment]
            sys.argv = [self.program_path, *self._program_args]
            if self._program_cwd and os.path.isdir(self._program_cwd):
                os.chdir(self._program_cwd)
            prog_dir = os.path.dirname(self.program_path)
            if prog_dir and prog_dir not in sys.path:
                sys.path.insert(0, prog_dir)
            # tokenize.open honors PEP 263 coding cookies and strips UTF-8 BOM.
            with tokenize.open(self.program_path) as handle:
                source = handle.read()
            code = compile(source, self.program_path, "exec")
            env: dict[str, Any] = {
                "__name__": "__main__",
                "__file__": self.program_path,
                "__package__": None,
            }
            self._bdb.run(code, env, env)
        except bdb.BdbQuit:
            exit_code = 0
        except Exception as exc:
            exit_code = 1
            if self.should_break_on_uncaught_exception() and not self._quitting:
                tb = exc.__traceback__
                target_frame = None
                while tb is not None:
                    if self._bdb._is_user_frame(tb.tb_frame):
                        target_frame = tb.tb_frame
                    tb = tb.tb_next
                if target_frame is not None:
                    self.on_paused(
                        target_frame,
                        reason="exception",
                        description=f"{type(exc).__name__}: {exc}",
                    )
            self.send_event("output", {"category": "stderr", "output": traceback.format_exc()})
        finally:
            stdout_redir.flush()
            stderr_redir.flush()
            sys.stdout = old_stdout
            sys.stderr = old_stderr
            sys.argv = old_argv
            self.send_event("exited", {"exitCode": exit_code})
            self.send_event("terminated", {})

    def handle_request(self, req: dict[str, Any]) -> None:
        cmd = str(req.get("command") or "")
        args = req.get("arguments")
        if not isinstance(args, dict):
            args = {}

        if cmd == "initialize":
            self.send_response(
                req,
                body={
                    "supportsConfigurationDoneRequest": True,
                    "supportsEvaluateForHovers": True,
                    "supportsTerminateRequest": True,
                    "exceptionBreakpointFilters": [
                        {"filter": "raised", "label": "Raised Exceptions", "default": False},
                        {"filter": "uncaught", "label": "Uncaught Exceptions", "default": False},
                    ],
                },
            )
            self.send_event("initialized")
            return

        if cmd == "launch":
            program = str(args.get("program") or "").strip()
            if not program:
                self.send_response(req, success=False, message="program is required")
                return
            resolved = os.path.realpath(program)
            if not os.path.isfile(resolved):
                self.send_response(req, success=False, message=f"program not found: {resolved}")
                return
            self.program_path = self._bdb.canonic(resolved)
            self._program_args = [str(a) for a in (args.get("args") or [])]
            self._program_cwd = str(args.get("cwd") or os.path.dirname(resolved))
            self._stop_on_entry = bool(args.get("stopOnEntry", False))
            self.send_response(req)
            return

        if cmd == "setBreakpoints":
            source = args.get("source")
            source_path = str((source if isinstance(source, dict) else {}).get("path") or "").strip()
            if not source_path:
                self.send_response(req, body={"breakpoints": []})
                return
            canon = self._bdb.canonic(os.path.realpath(source_path))
            self._bdb.clear_all_file_breaks(canon)
            verified_bps: list[dict[str, Any]] = []
            raw_bps = args.get("breakpoints")
            for bp in (raw_bps if isinstance(raw_bps, list) else []):
                if not isinstance(bp, dict):
                    continue
                line = _safe_int(bp.get("line"), 0)
                condition = str(bp.get("condition") or "").strip() or None
                if line < 1:
                    verified_bps.append({"verified": False, "line": line})
                    continue
                err = self._bdb.set_break(canon, line, cond=condition)
                verified_bps.append(
                    {
                        "verified": err is None,
                        "line": line,
                        **({"message": err} if err else {}),
                    }
                )
            self.send_response(req, body={"breakpoints": verified_bps})
            return

        if cmd == "setExceptionBreakpoints":
            raw_filters = args.get("filters")
            filters = [f for f in (raw_filters if isinstance(raw_filters, list) else []) if isinstance(f, str)]
            supported = {"raised", "uncaught"}
            with self._state_lock:
                self._exception_filters = {f for f in filters if f in supported}
            self.send_response(
                req,
                body={
                    "breakpoints": [
                        {"verified": f in supported}
                        for f in filters
                    ]
                },
            )
            return

        if cmd == "pause":
            with self._state_lock:
                self.stop_reason = "pause"
                self._initial_skip = False
                self._pause_requested = True
                self._bdb.set_step()
            self._reattach_target_trace()
            self.send_response(req)
            return

        if cmd == "configurationDone":
            self.send_response(req)
            if self._target_thread is None:
                with self._state_lock:
                    self._initial_skip = not self._stop_on_entry
                    self.stop_reason = "entry" if self._stop_on_entry else "breakpoint"
                self._target_thread = threading.Thread(
                    target=self._run_program,
                    name="minicode-dap-target",
                    daemon=True,
                )
                self._target_thread.start()
            return

        if cmd == "threads":
            self.send_response(req, body={"threads": [{"id": 1, "name": "MainThread"}]})
            return

        if cmd == "stackTrace":
            frames: list[dict[str, Any]] = []
            with self._state_lock:
                for fid, f in self._ordered_frames:
                    frames.append(
                        {
                            "id": fid,
                            "name": f.f_code.co_name,
                            "source": {"path": self._bdb.canonic(f.f_code.co_filename)},
                            "line": int(f.f_lineno),
                            "column": 1,
                        }
                    )
            self.send_response(req, body={"stackFrames": frames, "totalFrames": len(frames)})
            return

        if cmd == "scopes":
            frame_id = _safe_int(args.get("frameId"), 0)
            with self._state_lock:
                frame = self._frames_by_id.get(frame_id)
                if frame is None and self._ordered_frames:
                    frame = self._ordered_frames[0][1]
                locals_list: list[dict[str, Any]] = []
                globals_list: list[dict[str, Any]] = []
                if frame is not None:
                    for name, val in list(frame.f_locals.items())[:80]:
                        if str(name).startswith("__") and str(name).endswith("__"):
                            continue
                        locals_list.append(self._make_var_entry(str(name), val))
                    for name, val in list(frame.f_globals.items())[:80]:
                        if str(name).startswith("__") and str(name).endswith("__"):
                            continue
                        globals_list.append(self._make_var_entry(str(name), val))
                locals_ref = self._next_var_ref
                self._next_var_ref += 1
                self._var_refs[locals_ref] = locals_list
                globals_ref = self._next_var_ref
                self._next_var_ref += 1
                self._var_refs[globals_ref] = globals_list
            self.send_response(
                req,
                body={
                    "scopes": [
                        {
                            "name": "Locals",
                            "variablesReference": locals_ref,
                            "expensive": False,
                        },
                        {
                            "name": "Globals",
                            "variablesReference": globals_ref,
                            "expensive": True,
                        },
                    ]
                },
            )
            return

        if cmd == "variables":
            ref = _safe_int(args.get("variablesReference"), 0)
            with self._state_lock:
                if ref in self._var_refs:
                    items = list(self._var_refs[ref])
                elif ref in self._var_objects:
                    items = self._expand_object_locked(self._var_objects[ref])
                    self._var_refs[ref] = items
                else:
                    items = []
            self.send_response(req, body={"variables": items})
            return

        if cmd == "evaluate":
            expr = str(args.get("expression") or "").strip()
            frame_id = args.get("frameId")
            with self._state_lock:
                frame = (
                    self._frames_by_id.get(_safe_int(frame_id, -1))
                    if frame_id is not None
                    else (self._ordered_frames[0][1] if self._ordered_frames else None)
                )
            if frame is None:
                self.send_response(req, success=False, message="No active paused frame")
                return
            try:
                val = eval(expr, frame.f_globals, frame.f_locals)
                var_ref = 0
                if self._is_expandable(val):
                    with self._state_lock:
                        var_ref = self._next_var_ref
                        self._next_var_ref += 1
                        self._var_objects[var_ref] = val
                self.send_response(
                    req,
                    body={
                        "result": _safe_repr(val, limit=512),
                        "type": type(val).__name__,
                        "variablesReference": var_ref,
                    },
                )
            except Exception as exc:
                self.send_response(req, success=False, message=f"{type(exc).__name__}: {exc}")
            return

        if cmd in {"continue", "next", "stepIn", "stepOut"}:
            with self._state_lock:
                top_frame = self._ordered_frames[0][1] if self._ordered_frames else None
                if cmd == "continue":
                    self.stop_reason = "breakpoint"
                    self._bdb.set_continue()
                elif cmd == "next":
                    self.stop_reason = "step"
                    if top_frame is not None:
                        self._bdb.set_next(top_frame)
                    else:
                        self._bdb.set_step()
                elif cmd == "stepIn":
                    self.stop_reason = "step"
                    self._bdb.set_step()
                elif cmd == "stepOut":
                    self.stop_reason = "step"
                    if top_frame is not None:
                        self._bdb.set_return(top_frame)
                    else:
                        self._bdb.set_continue()
            self.send_response(req, body={"allThreadsContinued": True} if cmd == "continue" else {})
            self._resume_event.set()
            return

        if cmd in {"terminate", "disconnect"}:
            self._quitting = True
            self._bdb.set_quit()
            self._resume_event.set()
            self.send_response(req)
            if cmd == "disconnect":
                self._running = False
            return

        self.send_response(req, success=False, message=f"Unsupported DAP command: {cmd}")

    def _is_expandable(self, val: Any) -> bool:
        try:
            if isinstance(val, (dict, list, tuple, set)):
                return len(val) > 0
            if isinstance(val, (str, bytes, int, float, bool, type(None))):
                return False
            if callable(val) and not hasattr(val, "__dict__"):
                return False
            if hasattr(val, "__dict__"):
                return bool(vars(val))
            return False
        except Exception:
            return False

    def _make_var_entry(self, name: str, val: Any) -> dict[str, Any]:
        var_ref = 0
        if self._is_expandable(val):
            var_ref = self._next_var_ref
            self._next_var_ref += 1
            self._var_objects[var_ref] = val
        try:
            type_name = type(val).__name__
        except Exception:
            type_name = "object"
        return {
            "name": name,
            "value": _safe_repr(val),
            "type": type_name,
            "variablesReference": var_ref,
        }

    def _expand_object_locked(self, obj: Any) -> list[dict[str, Any]]:
        children: list[dict[str, Any]] = []
        try:
            if isinstance(obj, dict):
                for k, v in list(obj.items())[:50]:
                    children.append(self._make_var_entry(_safe_repr(k, limit=60), v))
            elif isinstance(obj, (list, tuple, set)):
                for idx, v in enumerate(list(obj)[:50]):
                    children.append(self._make_var_entry(f"[{idx}]", v))
            elif hasattr(obj, "__dict__"):
                for k, v in list(vars(obj).items())[:50]:
                    if str(k).startswith("__"):
                        continue
                    children.append(self._make_var_entry(str(k), v))
        except Exception as exc:
            children.append(
                {
                    "name": "<error>",
                    "value": f"<expansion failed: {type(exc).__name__}: {exc}>",
                    "type": "error",
                    "variablesReference": 0,
                }
            )
        return children

    def serve_forever(self) -> None:
        while self._running:
            msg = self.read_message()
            if msg is None:
                self._quitting = True
                self._bdb.set_quit()
                self._resume_event.set()
                break
            if msg.get("type") == "request":
                try:
                    self.handle_request(msg)
                except Exception as exc:
                    try:
                        self.send_response(
                            msg,
                            success=False,
                            message=f"{type(exc).__name__}: {exc}",
                        )
                    except Exception:
                        pass


def main() -> None:
    adapter = PythonDapAdapter(sys.stdin.buffer, sys.stdout.buffer)
    adapter.serve_forever()


if __name__ == "__main__":
    main()
