"""MiniCode's independently implemented Windows receiving helper.

Uses documented Win32 APIs, Pillow and psutil; contains no Codex runtime code.
Importing this module never enumerates, captures or operates a desktop.
"""
from __future__ import annotations

import base64, ctypes as C, io, json, os, sys, time
from ctypes import wintypes as W

from backend.mcp.native_cua_session import NativeCuaSession

_ERROR_ACCESS_DENIED, _CF_UNICODETEXT, _GMEM_MOVEABLE = 5, 13, 0x0002
_MOUSEEVENTF_WHEEL, _MOUSEEVENTF_HWHEEL = 0x0800, 0x01000
_KEYEVENTF_KEYUP, _KEYEVENTF_UNICODE, _WHEEL_DELTA = 0x0002, 0x0004, 120
_MOUSE_BUTTON_FLAGS = {"left": (2, 4), "right": (8, 16), "middle": (32, 64)}
_VK_MAP = {
    "CTRL": 0x11, "CONTROL": 0x11, "LCTRL": 0xA2, "RCTRL": 0xA3,
    "SHIFT": 0x10, "LSHIFT": 0xA0, "RSHIFT": 0xA1, "ALT": 0x12, "OPTION": 0x12,
    "LALT": 0xA4, "RALT": 0xA5, "META": 0x5B, "WIN": 0x5B, "WINDOWS": 0x5B,
    "CMD": 0x5B, "COMMAND": 0x5B, "SUPER": 0x5B, "LWIN": 0x5B, "RWIN": 0x5C, "RMETA": 0x5C,
    "ENTER": 0x0D, "RETURN": 0x0D, "TAB": 0x09, "ESC": 0x1B, "ESCAPE": 0x1B,
    "BACKSPACE": 0x08, "BKSP": 0x08, "DELETE": 0x2E, "DEL": 0x2E, "INSERT": 0x2D, "INS": 0x2D,
    "LEFT": 0x25, "ARROWLEFT": 0x25, "UP": 0x26, "ARROWUP": 0x26,
    "RIGHT": 0x27, "ARROWRIGHT": 0x27, "DOWN": 0x28, "ARROWDOWN": 0x28,
    "HOME": 0x24, "END": 0x23, "PAGEUP": 0x21, "PGUP": 0x21, "PAGEDOWN": 0x22, "PGDN": 0x22,
    "SPACE": 0x20, "SPACEBAR": 0x20, " ": 0x20, "CAPSLOCK": 0x14, "NUMLOCK": 0x90,
    "SCROLLLOCK": 0x91, "PRINTSCREEN": 0x2C, "PRTSC": 0x2C, "PAUSE": 0x13, "APPS": 0x5D, "MENU": 0x5D,
    "-": 0xBD, "MINUS": 0xBD, "=": 0xBB, "EQUAL": 0xBB, "EQUALS": 0xBB, "+": 0xBB, "PLUS": 0xBB,
    "[": 0xDB, "LBRACKET": 0xDB, "BRACKETLEFT": 0xDB, "]": 0xDD, "RBRACKET": 0xDD, "BRACKETRIGHT": 0xDD,
    "\\": 0xDC, "BACKSLASH": 0xDC, ";": 0xBA, "SEMICOLON": 0xBA, "'": 0xDE, "QUOTE": 0xDE, "APOSTROPHE": 0xDE,
    ",": 0xBC, "COMMA": 0xBC, ".": 0xBE, "PERIOD": 0xBE, "/": 0xBF, "SLASH": 0xBF, "`": 0xC0, "BACKQUOTE": 0xC0, "GRAVE": 0xC0,
    **{f"F{n}": 0x6F + n for n in range(1, 25)},
}


def _resolve_vk(key: str) -> int:
    if not isinstance(key, str) or not key:
        raise ValueError("Key name must be a non-empty string")
    if key == " " or not key.strip():
        return 0x20
    t = key.strip()
    u = t.upper()
    if u in _VK_MAP:
        return _VK_MAP[u]
    if len(t) == 1 and t.isascii() and t.isalnum():
        return ord(u)
    raise ValueError(f"Unsupported Windows virtual key: {key!r}")


def _parse_key_chord(key: str | list[str]) -> list[int]:
    if isinstance(key, list):
        if not key:
            raise ValueError("Key sequence must not be empty")
        return [_resolve_vk(item) for item in key]
    if not isinstance(key, str) or not key:
        raise ValueError("Key must be a non-empty string")
    if key in ("+", " "):
        return [_resolve_vk(key)]
    tail = key.endswith("++")
    parts = [p.strip() for p in (key[:-2] if tail else key).split("+") if p.strip()]
    if tail:
        parts.append("+")
    if not parts:
        raise ValueError(f"Unsupported Windows virtual key: {key!r}")
    return [_resolve_vk(p) for p in parts]


def _scroll_event(args: dict) -> INPUT:
    if args.get("delta") is not None:
        return INPUT(0, INPUTDATA(mi=MOUSEINPUT(0, 0, int(args["delta"]) & 0xFFFFFFFF, _MOUSEEVENTF_WHEEL)))
    d = str(args.get("direction") or "down").strip().lower()
    raw = args.get("pages", 1)
    mag = max(1, int(round(abs(float(raw.get("pixels", raw.get("amount", 120)))) / 40.0 * _WHEEL_DELTA))) if isinstance(raw, dict) else max(1, int(round(abs(float(1 if raw is None else raw)) * _WHEEL_DELTA * 3)))
    table = {"up": (_MOUSEEVENTF_WHEEL, mag), "down": (_MOUSEEVENTF_WHEEL, -mag), "right": (_MOUSEEVENTF_HWHEEL, mag), "left": (_MOUSEEVENTF_HWHEEL, -mag)}
    if d not in table:
        raise ValueError(f"Unsupported scroll direction: {d!r}")
    flag, signed = table[d]
    return INPUT(0, INPUTDATA(mi=MOUSEINPUT(0, 0, signed & 0xFFFFFFFF, flag)))


class MOUSEINPUT(C.Structure):
    _fields_ = [("dx", C.c_int32), ("dy", C.c_int32), ("mouseData", C.c_uint32),
        ("dwFlags", C.c_uint32), ("time", C.c_uint32), ("dwExtraInfo", C.c_size_t)]


class KEYBDINPUT(C.Structure):
    _fields_ = [("wVk", C.c_uint16), ("wScan", C.c_uint16), ("dwFlags", C.c_uint32),
        ("time", C.c_uint32), ("dwExtraInfo", C.c_size_t)]


class INPUTDATA(C.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT)]


class INPUT(C.Structure):
    _anonymous_ = ("data",)
    _fields_ = [("type", C.c_uint32), ("data", INPUTDATA)]


class BITMAPINFOHEADER(C.Structure):
    _fields_ = [("biSize", C.c_uint32), ("biWidth", C.c_int32), ("biHeight", C.c_int32),
        ("biPlanes", C.c_uint16), ("biBitCount", C.c_uint16), ("biCompression", C.c_uint32),
        ("biSizeImage", C.c_uint32), ("biXPelsPerMeter", C.c_int32),
        ("biYPelsPerMeter", C.c_int32), ("biClrUsed", C.c_uint32), ("biClrImportant", C.c_uint32)]


class WindowsDesktop:
    def __init__(self):
        if os.name != "nt":
            raise RuntimeError("MiniCode native CUA receiving currently supports Windows only")
        self.user = C.WinDLL("user32", use_last_error=True)
        self.kernel = C.WinDLL("kernel32", use_last_error=True)
        self.gdi = C.WinDLL("gdi32", use_last_error=True)
        self.callback = C.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)
        declarations = (
            (self.user, "SetProcessDpiAwarenessContext", [W.HANDLE], W.BOOL),
            (self.user, "EnumWindows", [self.callback, W.LPARAM], W.BOOL),
            (self.user, "IsWindowVisible", [W.HWND], W.BOOL),
            (self.user, "IsWindow", [W.HWND], W.BOOL),
            (self.user, "GetWindowTextLengthW", [W.HWND], C.c_int),
            (self.user, "GetWindowTextW", [W.HWND, W.LPWSTR, C.c_int], C.c_int),
            (self.user, "GetWindowThreadProcessId", [W.HWND, C.POINTER(W.DWORD)], W.DWORD),
            (self.user, "GetWindowRect", [W.HWND, C.POINTER(W.RECT)], W.BOOL),
            (self.user, "GetForegroundWindow", [], W.HWND),
            (self.user, "SetForegroundWindow", [W.HWND], W.BOOL),
            (self.user, "GetWindowDC", [W.HWND], W.HDC),
            (self.user, "ReleaseDC", [W.HWND, W.HDC], C.c_int),
            (self.user, "PrintWindow", [W.HWND, W.HDC, W.UINT], W.BOOL),
            (self.user, "GetSystemMetrics", [C.c_int], C.c_int),
            (self.user, "SendInput", [W.UINT, C.POINTER(INPUT), C.c_int], W.UINT),
            (self.user, "SetPropW", [W.HWND, W.LPCWSTR, W.HANDLE], W.BOOL),
            (self.user, "GetPropW", [W.HWND, W.LPCWSTR], W.HANDLE),
            (self.user, "RemovePropW", [W.HWND, W.LPCWSTR], W.HANDLE),
            (self.user, "OpenClipboard", [W.HWND], W.BOOL),
            (self.user, "CloseClipboard", [], W.BOOL),
            (self.user, "EmptyClipboard", [], W.BOOL),
            (self.user, "SetClipboardData", [W.UINT, W.HANDLE], W.HANDLE),
            (self.gdi, "CreateCompatibleDC", [W.HDC], W.HDC),
            (self.gdi, "CreateCompatibleBitmap", [W.HDC, C.c_int, C.c_int], W.HBITMAP),
            (self.gdi, "SelectObject", [W.HDC, W.HANDLE], W.HANDLE),
            (self.gdi, "DeleteObject", [W.HANDLE], W.BOOL),
            (self.gdi, "DeleteDC", [W.HDC], W.BOOL),
            (self.gdi, "GetDIBits", [W.HDC, W.HBITMAP, W.UINT, W.UINT, C.c_void_p,
                C.POINTER(BITMAPINFOHEADER), W.UINT], C.c_int),
            (self.kernel, "OpenProcess", [W.DWORD, W.BOOL, W.DWORD], W.HANDLE),
            (self.kernel, "CloseHandle", [W.HANDLE], W.BOOL),
            (self.kernel, "GetApplicationUserModelId", [W.HANDLE, C.POINTER(W.UINT), W.LPWSTR], W.LONG),
            (self.kernel, "GlobalAlloc", [W.UINT, C.c_size_t], W.HANDLE),
            (self.kernel, "GlobalLock", [W.HANDLE], C.c_void_p),
            (self.kernel, "GlobalUnlock", [W.HANDLE], W.BOOL),
            (self.kernel, "GlobalFree", [W.HANDLE], W.HANDLE),
        )
        for library, name, args, result in declarations:
            function = getattr(library, name)
            function.argtypes, function.restype = args, result
        if not self.user.SetProcessDpiAwarenessContext(C.c_void_p(-4)):
            error = C.get_last_error()
            if error != _ERROR_ACCESS_DENIED:
                raise C.WinError(error)

    def windows(self):
        result = []
        @self.callback
        def collect(hwnd, _):
            if self.user.IsWindowVisible(hwnd):
                title = self.title(hwnd)
                if title:
                    pid = W.DWORD()
                    self.user.GetWindowThreadProcessId(hwnd, C.byref(pid))
                    result.append({"window_id": str(hwnd), "pid": pid.value, "title": title})
            return True
        if not self.user.EnumWindows(collect, 0):
            raise C.WinError(C.get_last_error())
        return result

    def title(self, hwnd):
        text = C.create_unicode_buffer(self.user.GetWindowTextLengthW(hwnd) + 1)
        self.user.GetWindowTextW(hwnd, text, len(text))
        return text.value

    def identity(self, hwnd):
        import psutil
        if not self.user.IsWindow(hwnd):
            raise RuntimeError("The selected window no longer exists")
        pid = W.DWORD()
        self.user.GetWindowThreadProcessId(hwnd, C.byref(pid))
        process = psutil.Process(pid.value)
        executable, created = process.exe(), process.create_time()
        if process.name().casefold() in {"applicationframehost.exe", "wwahost.exe"}:
            raise RuntimeError("Hosted Windows app identity requires per-window AUMID resolution; this independent provider does not grant access through the shared host executable")
        handle = self.kernel.OpenProcess(0x1000, False, pid.value)
        if not handle:
            raise C.WinError(C.get_last_error())
        try:
            size = W.UINT()
            status = self.kernel.GetApplicationUserModelId(handle, C.byref(size), None)
            if status == 15703:  # APPMODEL_ERROR_NO_APPLICATION: an unpackaged executable.
                aumid = None
            elif status == 122:  # ERROR_INSUFFICIENT_BUFFER: the API returns its required size.
                value = C.create_unicode_buffer(size.value)
                status = self.kernel.GetApplicationUserModelId(handle, C.byref(size), value)
                if status:
                    raise OSError(status, "GetApplicationUserModelId failed")
                aumid = value.value
            else:
                raise OSError(status, "GetApplicationUserModelId did not return an application identity")
        finally:
            self.kernel.CloseHandle(handle)
        return {"pid": pid.value, "created": created, "executable": executable,
            "aumid": aumid, "app_id": aumid or executable.casefold(), "name": process.name()}

    def bounds(self, hwnd):
        rect = W.RECT()
        if not self.user.GetWindowRect(hwnd, C.byref(rect)):
            raise C.WinError(C.get_last_error())
        return {"x": rect.left, "y": rect.top, "width": rect.right - rect.left, "height": rect.bottom - rect.top}

    def summary(self, hwnd):
        return {"title": self.title(hwnd), "bounds": self.bounds(hwnd)}

    def state(self, hwnd, token):
        return self.summary(hwnd)

    def authorize(self, hwnd, token):
        self.check_pin(hwnd, token)

    def pin(self, hwnd, token):
        if not self.user.SetPropW(hwnd, "MiniCode.Cua." + token, 1):
            raise C.WinError(C.get_last_error())

    def check_pin(self, hwnd, token):
        if self.user.GetPropW(hwnd, "MiniCode.Cua." + token) != 1:
            raise RuntimeError("The original window target was destroyed or replaced")

    def unpin(self, hwnd, token):
        self.user.RemovePropW(hwnd, "MiniCode.Cua." + token)

    def capture(self, hwnd):
        from PIL import Image
        bounds = self.bounds(hwnd)
        width, height = bounds["width"], bounds["height"]
        if width <= 0 or height <= 0:
            raise RuntimeError("The selected window has no capturable area")
        source = self.user.GetWindowDC(hwnd)
        if not source:
            raise C.WinError(C.get_last_error())
        try:
            memory = self.gdi.CreateCompatibleDC(source)
            if not memory:
                raise C.WinError(C.get_last_error())
            try:
                bitmap = self.gdi.CreateCompatibleBitmap(source, width, height)
                if not bitmap:
                    raise C.WinError(C.get_last_error())
                try:
                    original = self.gdi.SelectObject(memory, bitmap)
                    try:
                        if not self.user.PrintWindow(hwnd, memory, 2):  # PW_RENDERFULLCONTENT; never capture the desktop as a substitute.
                            raise RuntimeError("Windows PrintWindow could not capture the selected window")
                    finally:
                        self.gdi.SelectObject(memory, original)
                    header = BITMAPINFOHEADER(C.sizeof(BITMAPINFOHEADER), width, -height, 1, 32)
                    pixels = C.create_string_buffer(width * height * 4)
                    if self.gdi.GetDIBits(memory, bitmap, 0, height, pixels, C.byref(header), 0) != height:
                        raise RuntimeError("Windows GetDIBits did not return the complete window image")
                    image = Image.frombytes("RGB", (width, height), pixels.raw, "raw", "BGRX")
                    encoded = io.BytesIO()
                    image.save(encoded, format="PNG")
                    return {"mimeType": "image/png", "data": base64.b64encode(encoded.getvalue()).decode(),
                        "width": width, "height": height}
                finally:
                    self.gdi.DeleteObject(bitmap)
            finally:
                self.gdi.DeleteDC(memory)
        finally:
            self.user.ReleaseDC(hwnd, source)

    def capture_target(self, hwnd, token):
        self.check_pin(hwnd, token)
        return self.capture(hwnd)

    def focus(self, hwnd):
        self.user.SetForegroundWindow(hwnd)
        if self.user.GetForegroundWindow() != hwnd:
            raise RuntimeError("Windows did not grant foreground input to the selected window")

    def send(self, hwnd, events, check_target):
        self.focus(hwnd)
        check_target()
        if self.user.GetForegroundWindow() != hwnd:
            raise RuntimeError("Foreground changed before the selected window's input could be sent")
        batch = (INPUT * len(events))(*events)
        sent = self.user.SendInput(len(batch), batch, C.sizeof(INPUT))
        if sent != len(batch):
            raise RuntimeError(f"Windows SendInput accepted {sent} of {len(batch)} target events")

    def move_event(self, hwnd, x, y):
        bounds = self.bounds(hwnd)
        if not (0 <= x < bounds["width"] and 0 <= y < bounds["height"]):
            raise ValueError("Input coordinates must remain inside the selected window image")
        left, top = self.user.GetSystemMetrics(76), self.user.GetSystemMetrics(77)
        width, height = self.user.GetSystemMetrics(78), self.user.GetSystemMetrics(79)
        if width <= 1 or height <= 1:
            raise RuntimeError("Windows virtual screen dimensions are unavailable")
        return INPUT(0, INPUTDATA(mi=MOUSEINPUT(round((bounds["x"] + x - left) * 65535 / (width - 1)),
            round((bounds["y"] + y - top) * 65535 / (height - 1)), 0, 0xC001)))

    def _set_clipboard_text(self, text: str) -> None:
        buf = (text + "\x00").encode("utf-16-le")
        if not self.user.OpenClipboard(None):
            raise C.WinError(C.get_last_error())
        h = None
        try:
            if not self.user.EmptyClipboard():
                raise C.WinError(C.get_last_error())
            h = self.kernel.GlobalAlloc(_GMEM_MOVEABLE, len(buf))
            if not h:
                raise C.WinError(C.get_last_error())
            ptr = self.kernel.GlobalLock(h)
            if not ptr:
                raise C.WinError(C.get_last_error())
            try:
                C.memmove(ptr, buf, len(buf))
            finally:
                self.kernel.GlobalUnlock(h)
            if not self.user.SetClipboardData(_CF_UNICODETEXT, h):
                raise C.WinError(C.get_last_error())
            h = None
        finally:
            if h:
                self.kernel.GlobalFree(h)
            self.user.CloseClipboard()

    @staticmethod
    def _btn(args: dict) -> tuple[int, int]:
        name = str(args.get("mouse_button", args.get("button", "left"))).strip().lower()
        if name not in _MOUSE_BUTTON_FLAGS:
            raise ValueError(f"Unsupported mouse button: {name!r}")
        return _MOUSE_BUTTON_FLAGS[name]

    @staticmethod
    def _key_events(keys: list[int], flag: int = 0) -> list[INPUT]:
        return [INPUT(1, INPUTDATA(ki=KEYBDINPUT(k, 0, flag))) for k in keys]

    def input(self, hwnd, method, args, check_target):
        if method == "focus":
            self.focus(hwnd); check_target(); return
        if method == "type_text":
            u = args["text"].encode("utf-16-le")
            events = [INPUT(1, INPUTDATA(ki=KEYBDINPUT(0, int.from_bytes(u[i:i + 2], "little"), f)))
                for i in range(0, len(u), 2) for f in (_KEYEVENTF_UNICODE, _KEYEVENTF_UNICODE | _KEYEVENTF_KEYUP)]
        elif method in ("keypress", "press_key"):
            keys = _parse_key_chord(args["keys"] if method == "keypress" else args["key"])
            down, up = self._key_events(keys), self._key_events(list(reversed(keys)), _KEYEVENTF_KEYUP)
            dur = float(args.get("duration") or 0) if method == "press_key" else 0.0
            if dur > 0:
                self.send(hwnd, down, check_target); time.sleep(min(dur, 10.0)); self.send(hwnd, up, check_target); return
            events = down + up
        elif method == "drag":
            down, up = self._btn(args)
            fx, fy = args.get("from_x", args.get("x")), args.get("from_y", args.get("y"))
            events = [self.move_event(hwnd, fx, fy), INPUT(0, INPUTDATA(mi=MOUSEINPUT(0, 0, 0, down))),
                self.move_event(hwnd, args["to_x"], args["to_y"]), INPUT(0, INPUTDATA(mi=MOUSEINPUT(0, 0, 0, up)))]
        elif method == "paste":
            fmt = str(args.get("format", "text")).strip().lower()
            if fmt not in {"text", "plain", "text/plain"}:
                raise ValueError(f"Unsupported Windows paste format: {fmt!r}")
            self._set_clipboard_text(str(args["text"]))
            pk = [0x11, ord("V")]
            events = self._key_events(pk) + self._key_events(list(reversed(pk)), _KEYEVENTF_KEYUP)
        elif method == "click":
            down, up = self._btn(args)
            mods = _parse_key_chord(args["key"]) if args.get("key") else []
            md, mu = self._key_events(mods), self._key_events(list(reversed(mods)), _KEYEVENTF_KEYUP)
            mv, dur = self.move_event(hwnd, args["x"], args["y"]), float(args.get("duration") or 0)
            if dur > 0:
                self.send(hwnd, [mv, *md, INPUT(0, INPUTDATA(mi=MOUSEINPUT(0, 0, 0, down)))], check_target)
                time.sleep(min(dur, 10.0))
                self.send(hwnd, [INPUT(0, INPUTDATA(mi=MOUSEINPUT(0, 0, 0, up))), *mu], check_target)
                return
            clicks = [INPUT(0, INPUTDATA(mi=MOUSEINPUT(0, 0, 0, f))) for _ in range(max(1, int(args.get("click_count", 1)))) for f in (down, up)]
            events = [mv, *md, *clicks, *mu]
        elif method == "scroll":
            events = [self.move_event(hwnd, args["x"], args["y"]), _scroll_event(args)]
        elif method == "move":
            events = [self.move_event(hwnd, args["x"], args["y"])]
        else:
            raise ValueError("Unsupported native input operation: " + method)
        if events:
            self.send(hwnd, events, check_target)


def main():
    from PIL import Image
    import psutil
    del Image, psutil
    desktop = WindowsDesktop()
    raw = json.loads(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1] else []
    cleaned = 0
    for pin in raw if isinstance(raw, list) else []:
        if isinstance(pin, dict) and pin.get("window_id") is not None and pin.get("target"):
            try:
                desktop.unpin(int(pin["window_id"]), str(pin["target"]))
                cleaned += 1
            except Exception:
                pass
    store = None
    if len(sys.argv) > 2 and sys.argv[2]:
        from backend.mcp.cua_approval_store import NativeAppApprovalStore
        from pathlib import Path
        store = NativeAppApprovalStore(Path(sys.argv[2]))
    session = NativeCuaSession(desktop, store)
    print(json.dumps({"ready": True, "implementation": "minicode-win32", "platform": sys.platform, "cleanedTargetCount": cleaned}), flush=True)
    try:
        for line in sys.stdin:
            if not line.strip():
                continue
            rid = None
            try:
                req = json.loads(line)
                if not isinstance(req, dict):
                    raise ValueError("Request payload must be a JSON object")
                rid = req.get("id")
                res = {"id": rid, "result": session.dispatch(req["method"], req["args"], req["owner"])}
            except Exception as err:
                res = {"id": rid, "error": f"{type(err).__name__}: {err}"}
            print(json.dumps(res), flush=True)
    finally:
        session.close()


if __name__ == "__main__":
    main()
