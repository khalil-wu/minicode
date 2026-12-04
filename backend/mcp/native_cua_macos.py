"""MiniCode's independent macOS receiver, using its own native window helper."""
from __future__ import annotations

import errno, json, os, platform, select, signal, subprocess, sys, time
from pathlib import Path

from backend.mcp.native_cua_session import NativeCuaSession

IMPLEMENTATION = "minicode-macos"
DEFAULT_STARTUP_TIMEOUT_SECONDS = 10.0
DEFAULT_REQUEST_TIMEOUT_SECONDS = 30.0
DEFAULT_CLOSE_TIMEOUT_SECONDS = 5.0
DEFAULT_KILL_DRAIN_TIMEOUT_SECONDS = 2.0


def _env_timeout(name: str, default: float) -> float:
    try:
        v = float(os.environ.get(name, "").strip())
        return v if v > 0 else default
    except ValueError:
        return default


def native_macos_helper_path() -> Path:
    architecture = {"arm64": "aarch64", "x86_64": "x86_64"}[platform.machine()]
    return Path(__file__).parent / "resources" / (architecture + "-apple-darwin") / "cua-macos"


def probe_native_macos(helper_path: Path | None = None):
    if sys.platform != "darwin":
        raise RuntimeError("MiniCode macOS Computer Use requires a macOS receiving interpreter")
    helper_path = helper_path if helper_path is not None else native_macos_helper_path()
    result = subprocess.run([str(helper_path), "--probe"], capture_output=True, text=True, check=True, timeout=10)
    receipt = json.loads(result.stdout)
    if (receipt["implementation"] != IMPLEMENTATION or receipt["platform"] != "darwin"
            or receipt["parentPid"] != os.getpid() or not receipt["ready"]):
        raise ConnectionError("The native executable did not confirm MiniCode's macOS receiver")
    return receipt


def _to_bytes(val) -> bytes:
    if not val:
        return b""
    return val if isinstance(val, bytes) else str(val).encode("utf-8", errors="replace")


class MacDesktop:
    def __init__(self, helper_path, *, startup_timeout=None, request_timeout=None, close_timeout=None):
        self.startup_timeout = float(startup_timeout) if startup_timeout is not None else _env_timeout("MINICODE_CUA_MACOS_STARTUP_TIMEOUT_SECONDS", DEFAULT_STARTUP_TIMEOUT_SECONDS)
        self.request_timeout = float(request_timeout) if request_timeout is not None else _env_timeout("MINICODE_CUA_MACOS_REQUEST_TIMEOUT_SECONDS", DEFAULT_REQUEST_TIMEOUT_SECONDS)
        self.close_timeout = float(close_timeout) if close_timeout is not None else _env_timeout("MINICODE_CUA_MACOS_CLOSE_TIMEOUT_SECONDS", DEFAULT_CLOSE_TIMEOUT_SECONDS)
        self.process = subprocess.Popen([str(helper_path)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=False, bufsize=0)
        self._buf = bytearray()
        self.sequence, self.closed, self.close_receipt = 0, False, None
        try:
            line = self._readline(self.startup_timeout, "startup receipt")
            if not line:
                raise ConnectionError("The original macOS native helper exited before startup")
            self.native_receipt = json.loads(line)
            if (self.native_receipt["implementation"] != IMPLEMENTATION
                    or self.native_receipt["platform"] != "darwin"
                    or self.native_receipt["pid"] != self.process.pid
                    or self.native_receipt["parentPid"] != os.getpid()
                    or not self.native_receipt["ready"]):
                raise ConnectionError("The original native helper did not confirm its macOS process identity")
        except BaseException:
            try:
                self.close("native startup failed")
            except ConnectionError:
                pass
            raise

    def _readline(self, timeout: float, ctx: str) -> str:
        nl = self._buf.find(b"\n")
        if nl >= 0:
            out = bytes(self._buf[:nl + 1]); del self._buf[:nl + 1]
            return out.decode("utf-8")
        if self.process.stdout is None:
            return ""
        fd, deadline = self.process.stdout.fileno(), time.monotonic() + max(0.01, float(timeout))
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError(f"macOS native helper timed out after {timeout:.1f}s waiting for {ctx}")
            try:
                ready, _, _ = select.select([fd], [], [], rem)
                if not ready:
                    raise TimeoutError(f"macOS native helper timed out after {timeout:.1f}s waiting for {ctx}")
                chunk = os.read(fd, 65536)
            except InterruptedError:
                continue
            except OSError as exc:
                if exc.errno == errno.EINTR:
                    continue
                raise
            if not chunk:
                out = bytes(self._buf); self._buf.clear()
                return out.decode("utf-8") if out else ""
            self._buf.extend(chunk)
            nl = self._buf.find(b"\n")
            if nl >= 0:
                out = bytes(self._buf[:nl + 1]); del self._buf[:nl + 1]
                return out.decode("utf-8")

    def request(self, method, args, *, timeout: float | None = None):
        if self.closed:
            raise ConnectionError("The original macOS native receiving process is closed")
        self.sequence += 1
        try:
            self.process.stdin.write((json.dumps({"id": self.sequence, "method": method, "args": args}) + "\n").encode("utf-8"))
            self.process.stdin.flush()
        except OSError as exc:
            raise ConnectionError(f"macOS native helper write failed: {exc}") from exc
        try:
            line = self._readline(self.request_timeout if timeout is None else float(timeout), method)
        except TimeoutError:
            try:
                self.close(f"request {method} timed out")
            except ConnectionError:
                pass
            raise
        if not line:
            raise ConnectionError("The original macOS native helper exited before replying")
        reply = json.loads(line)
        if reply["id"] != self.sequence:
            raise ConnectionError("macOS native reply belongs to another original request")
        if "error" in reply:
            raise RuntimeError(reply["error"])
        return reply["result"]

    def windows(self): return self.request("list_windows", {})
    def identity(self, hwnd): return self.request("identity", {"window_id": str(hwnd)})
    def summary(self, hwnd): return self.request("summary", {"window_id": str(hwnd)})
    def pin(self, hwnd, token): self.request("pin", {"window_id": str(hwnd), "target": token})
    def check_pin(self, hwnd, token): self.request("check_pin", {"window_id": str(hwnd), "target": token})
    def unpin(self, hwnd, token):
        if not self.closed: self.request("unpin", {"window_id": str(hwnd), "target": token})
    def authorize(self, hwnd, token): self.request("authorize", {"window_id": str(hwnd), "target": token})
    def state(self, hwnd, token): return self.request("get_state", {"window_id": str(hwnd), "target": token})
    def capture_target(self, hwnd, token): return self.request("screenshot", {"window_id": str(hwnd), "target": token})
    def input(self, hwnd, method, args, check_target):
        check_target()
        return self.request(method, {**args, "window_id": str(hwnd)})

    def close(self, reason):
        if self.closed:
            return self.close_receipt
        self.closed = True
        if self.process.poll() is None:
            try: self.process.terminate()
            except ProcessLookupError: pass
        forced, out_parts, err_parts = False, ([bytes(self._buf)] if self._buf else []), []
        self._buf.clear()
        try:
            o, e = self.process.communicate(timeout=self.close_timeout)
            out_parts.append(_to_bytes(o)); err_parts.append(_to_bytes(e))
        except subprocess.TimeoutExpired as exc:
            forced = True
            out_parts.append(_to_bytes(exc.output)); err_parts.append(_to_bytes(exc.stderr))
            if self.process.poll() is None:
                try: self.process.kill()
                except ProcessLookupError: pass
            try:
                o, e = self.process.communicate(timeout=DEFAULT_KILL_DRAIN_TIMEOUT_SECONDS)
                out_parts.append(_to_bytes(o)); err_parts.append(_to_bytes(e))
            except subprocess.TimeoutExpired as ke:
                out_parts.append(_to_bytes(ke.output)); err_parts.append(_to_bytes(ke.stderr))
                try: self.process.wait(timeout=1.0)
                except subprocess.TimeoutExpired: pass
        output = b"".join(out_parts).decode("utf-8", errors="replace")
        errors = b"".join(err_parts).decode("utf-8", errors="replace")
        native_closed = None
        for ln in output.splitlines():
            if '"nativeClosed"' in ln:
                try: native_closed = json.loads(ln); break
                except json.JSONDecodeError: pass
        self.close_receipt = {"implementation": IMPLEMENTATION, "pid": self.process.pid, "code": self.process.returncode,
            "reason": reason, "forcedKill": forced, "native": native_closed, "stderr": errors}
        print(json.dumps({"native_cua_close": self.close_receipt}), file=sys.stderr, flush=True)
        if (forced or self.process.returncode != 0 or native_closed is None
                or native_closed["pid"] != self.process.pid or native_closed["remainingTargetCount"] != 0):
            raise ConnectionError("Original macOS native process did not confirm cleanup: " + json.dumps(self.close_receipt))
        return self.close_receipt


def main():
    if sys.platform != "darwin":
        raise RuntimeError("MiniCode macOS Computer Use requires the actual macOS receiving interpreter")
    cleanups = json.loads(sys.argv[1])
    if cleanups:
        raise ValueError("macOS window nonces are owned by their original native process and cannot be transferred")
    desktop = MacDesktop(Path(sys.argv[3]))
    approval_store = None
    if sys.argv[2]:
        from backend.mcp.cua_approval_store import NativeAppApprovalStore
        approval_store = NativeAppApprovalStore(Path(sys.argv[2]))
    session = NativeCuaSession(desktop, approval_store)

    def terminate_original_receiver(_signal, _frame):
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, terminate_original_receiver)
    print(json.dumps({"ready": True, "implementation": IMPLEMENTATION, "platform": sys.platform,
        "native": desktop.native_receipt, "cleanedTargetCount": 0}), flush=True)
    try:
        for line in sys.stdin:
            request = json.loads(line)
            try:
                result = session.dispatch(request["method"], request["args"], request["owner"])
                response = {"id": request["id"], "result": result}
            except Exception as error:
                response = {"id": request["id"], "error": f"{type(error).__name__}: {error}"}
            print(json.dumps(response), flush=True)
    finally:
        try:
            desktop.close("original receiving helper closed")
        finally:
            session.close()


if __name__ == "__main__":
    main()
