"""Build the self-contained MiniCode CUA server for the receiving executor."""
from __future__ import annotations

import base64
from dataclasses import replace
import io
import json
import ntpath
from pathlib import Path
import posixpath
import sys
import tokenize
import zlib

from backend.mcp.node_repl import _SERVER

ROOT = Path(__file__).parent
PROVIDER = "minicode-win32"
MACOS_PROVIDER = "minicode-macos"
NATIVE_PROVIDER = "minicode-native"
NATIVE_PROVIDERS = (PROVIDER, MACOS_PROVIDER, NATIVE_PROVIDER)
_BMP14_OFFSET = 0x4E00


def _encode_bmp14(data: bytes) -> str:
    """Pack bytes at 14 bits per BMP UTF-16 code unit (zero quotes/backslashes/surrogates)."""
    chars: list[str] = []
    buf = 0
    bits = 0
    for byte in data:
        buf = (buf << 8) | byte
        bits += 8
        while bits >= 14:
            bits -= 14
            chars.append(chr(_BMP14_OFFSET + ((buf >> bits) & 0x3FFF)))
        buf &= (1 << bits) - 1
    if bits:
        chars.append(chr(_BMP14_OFFSET + ((buf << (14 - bits)) & 0x3FFF)))
    return "".join(chars)


def _strip_py_comments(source: str) -> str:
    tokens = [tok for tok in tokenize.generate_tokens(io.StringIO(source).readline) if tok.type != tokenize.COMMENT]
    return tokenize.untokenize(tokens)


def _compact_js(source: str) -> str:
    out: list[str] = []
    in_template = False
    for line in source.splitlines():
        if not in_template:
            stripped = line.strip()
            if not stripped or stripped.startswith("//"):
                continue
            out.append(stripped)
        else:
            out.append(line)
        # Track unescaped backticks so multiline template literals keep exact indentation.
        escaped = False
        for ch in line:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == "`":
                in_template = not in_template
    return "\n".join(out)


def is_native_cua(config):
    return config.env.get("MINICODE_CUA_PROVIDER") in NATIVE_PROVIDERS


def receiving_implementation(provider, receiving_os):
    if provider == PROVIDER:
        if receiving_os != "windows":
            raise ValueError("MiniCode Windows CUA requires a Windows receiving environment")
        return PROVIDER
    if provider == MACOS_PROVIDER:
        if receiving_os != "macos":
            raise ValueError("MiniCode macOS CUA requires a macOS receiving environment")
        return MACOS_PROVIDER
    if provider == NATIVE_PROVIDER:
        if receiving_os == "windows":
            return PROVIDER
        if receiving_os == "macos":
            return MACOS_PROVIDER
        raise ValueError("MiniCode native CUA has no adapter for the captured " + receiving_os + " receiving environment")
    raise ValueError("The selected provider is not a MiniCode native CUA receiver")


def build_native_bootstrap(*, python, app_access, native_source=None, approval_home=None, python_module_root=None,
        implementation=PROVIDER, native_helper=None, enabled_surfaces=("computer",), local_entry=False,
        expose_turn_ended=False):
    if native_source is None and (local_entry or python_module_root is not None):
        # The local receiver already owns these packaged modules. Inlining
        # them into --eval also duplicates them inside the Windows sandbox
        # launch request, where the complete argv can exceed CreateProcess.
        options = {"python": python, "pythonModuleRoot": python_module_root,
            "appAccess": app_access, "approvalHome": approval_home, "implementation": implementation,
            "nativeHelper": native_helper, "enabledSurfaces": list(enabled_surfaces),
            "exposeTurnEnded": bool(expose_turn_ended)}
        return ("const {startNativeCua}=await import(" + json.dumps((ROOT / "native_cua_entry.mjs").as_uri())
            + ");await startNativeCua(" + json.dumps(options, separators=(",", ":")) + ");")
    session_src = ""
    receiver_src = ""
    python_prefix = ""
    if "computer" in enabled_surfaces:
        module_name = {PROVIDER: "native_cua_windows.py", MACOS_PROVIDER: "native_cua_macos.py"}[implementation]
        source = native_source if native_source is not None else (ROOT / module_name).read_text(encoding="utf-8")
        # The remote payload executes the same shared session and platform receiver;
        # no receiving checkout is assumed or duplicated into a compatibility shim.
        session_src = _strip_py_comments((ROOT / "native_cua_session.py").read_text(encoding="utf-8"))
        receiver_src = _strip_py_comments(source).replace("\nfrom backend.mcp.native_cua_session import NativeCuaSession\n", "\n")
        python_prefix = "import sys;sys.path.insert(0," + repr(python_module_root) + ");" if python_module_root is not None else ""
    options = {"python": python, "pythonSource": None, "appAccess": app_access, "approvalHome": approval_home,
        "implementation": implementation, "nativeHelper": native_helper, "enabledSurfaces": list(enabled_surfaces),
        "exposeTurnEnded": bool(expose_turn_ended)}
    parts = [
        _compact_js((ROOT / "native_cua_api.mjs").read_text(encoding="utf-8")),
        _compact_js((ROOT / "native_cua_bridge.mjs").read_text(encoding="utf-8")),
        _compact_js(_SERVER),
        session_src,
        receiver_src,
        python_prefix,
        json.dumps(options, separators=(",", ":")),
    ]
    # Pack raw sources once with NUL separators + zlib level-9 + 14-bit BMP
    # UTF-16 code units (0.571x chars/byte, zero quotes/backslashes/surrogates)
    # so the remote Windows CreateProcessW command line stays well under 32,767.
    compressed = zlib.compress("\x00".join(parts).encode("utf-8"), level=9)
    payload = _encode_bmp14(compressed)
    return (
        f"const s='{payload}',N={len(compressed)},o=Buffer.alloc(N);"
        "let b=0,k=0,p=0;for(let i=0;i<s.length;i++){b=(b<<14)|(s.charCodeAt(i)-0x4e00);k+=14;"
        "while(k>=8&&p<N){k-=8;o[p++]=(b>>>k)&255;b&=(1<<k)-1;}}"
        "const Z=await import('node:zlib');"
        "const [api,bridge,node,sess,recv,pfx,optStr]=Z.inflateSync(o).toString().split('\\0');"
        "const options=JSON.parse(optStr);"
        "if(recv){const c=Z.gzipSync(JSON.stringify({session:sess,receiver:recv})).toString('base64');"
        "options.pythonSource=pfx+\"import base64,gzip,json;native_bundle=json.loads(gzip.decompress(base64.b64decode('\"+c+\"')));exec(native_bundle['session']);exec(native_bundle['receiver'])\";}"
        "const asM=t=>'data:text/javascript;base64,'+Buffer.from(t).toString('base64');"
        "options.apiModule=asM(api);"
        "const {createNativeCuaExtension}=await import(asM(bridge));"
        "globalThis.__minicodeNodeReplExtension=({send})=>createNativeCuaExtension({...options,send});"
        "await import(asM(node));"
    )


def native_cua_config(selected, attachment, app_access):
    enabled_surfaces = tuple(dict.fromkeys(value.strip()
        for value in selected.env["CUA_REPL_ENABLED_SURFACES"].split(",") if value.strip()))
    if not enabled_surfaces or not set(enabled_surfaces) <= {"computer", "browser"}:
        raise ValueError("MiniCode native CUA requires a nonempty selection of computer or browser surfaces")
    implementation = python = native_helper = approval_home = python_module_root = None
    if "computer" in enabled_surfaces:
        implementation = receiving_implementation(selected.env["MINICODE_CUA_PROVIDER"], attachment.peer_info["platformOs"])
        if attachment.is_remote:
            python = selected.env["MINICODE_CUA_PYTHON"]
            path_module = ntpath if implementation == PROVIDER else posixpath
            if not path_module.isabs(python):
                raise ValueError("MINICODE_CUA_PYTHON must be the absolute Python path on the captured receiving host")
            if implementation == MACOS_PROVIDER:
                native_helper = selected.env["MINICODE_CUA_NATIVE_HELPER"]
                if not posixpath.isabs(native_helper):
                    raise ValueError("MINICODE_CUA_NATIVE_HELPER must be the absolute independent helper path on the receiving macOS host")
        else:
            python = sys.executable
            python_module_root = str(ROOT.parent.parent)
            if implementation == MACOS_PROVIDER:
                from backend.mcp.native_cua_macos import native_macos_helper_path, probe_native_macos
                native_helper = str(native_macos_helper_path())
                probe_native_macos(Path(native_helper))
            from backend.mcp.cua_approval_store import native_approval_home
            approval_home = str(native_approval_home())
    expose_turn_ended = bool(selected.enabled_tools and "turn_ended" in selected.enabled_tools)
    bootstrap = build_native_bootstrap(python=python, app_access=app_access,
        approval_home=approval_home, python_module_root=python_module_root,
        implementation=implementation, native_helper=native_helper, enabled_surfaces=enabled_surfaces,
        local_entry=not attachment.is_remote, expose_turn_ended=expose_turn_ended)
    env = {**selected.env, "CUA_REPL_ENABLED_SURFACES": ",".join(enabled_surfaces),
        **({"ELECTRON_RUN_AS_NODE": "1"} if not attachment.is_remote else {})}
    return replace(selected, args=["--expose-internals", "--input-type=module", "--eval", bootstrap], env=env)


class NativeCuaTurnControl:
    def __init__(self, client):
        self.client = client

    async def request(self, method, params):
        name = {"closeActiveTurn": "__minicode_close_cua_turn", "closeThread": "__minicode_close_cua_thread"}[method]
        result = await self.client._request("tools/call", {"name": name, "arguments": params})
        if result.get("isError"):
            raise ConnectionError("Native CUA close failed: " + str(result["content"]))
        return result["structuredContent"]["closed"]
