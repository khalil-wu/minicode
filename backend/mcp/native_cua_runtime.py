"""Build the self-contained MiniCode CUA server for the receiving executor."""
from __future__ import annotations

import base64
from dataclasses import replace
import gzip
import json
import ntpath
from pathlib import Path
import posixpath
import sys

from backend.mcp.node_repl import _SERVER

ROOT = Path(__file__).parent
PROVIDER = "minicode-win32"
MACOS_PROVIDER = "minicode-macos"
NATIVE_PROVIDER = "minicode-native"
NATIVE_PROVIDERS = (PROVIDER, MACOS_PROVIDER, NATIVE_PROVIDER)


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
        implementation=PROVIDER, native_helper=None, enabled_surfaces=("computer",), local_entry=False):
    if native_source is None and (local_entry or python_module_root is not None):
        # The local receiver already owns these packaged modules. Inlining
        # them into --eval also duplicates them inside the Windows sandbox
        # launch request, where the complete argv can exceed CreateProcess.
        options = {"python": python, "pythonModuleRoot": python_module_root,
            "appAccess": app_access, "approvalHome": approval_home, "implementation": implementation,
            "nativeHelper": native_helper, "enabledSurfaces": list(enabled_surfaces)}
        return ("const {startNativeCua}=await import(" + json.dumps((ROOT / "native_cua_entry.mjs").as_uri())
            + ");await startNativeCua(" + json.dumps(options, separators=(",", ":")) + ");")
    python_bundle = None
    python_prefix = ""
    if "computer" in enabled_surfaces:
        module_name = {PROVIDER: "native_cua_windows.py", MACOS_PROVIDER: "native_cua_macos.py"}[implementation]
        source = native_source if native_source is not None else (ROOT / module_name).read_text(encoding="utf-8")
        # The remote payload executes the same shared session and platform receiver;
        # no receiving checkout is assumed or duplicated into a compatibility shim.
        python_bundle = {"session": (ROOT / "native_cua_session.py").read_text(encoding="utf-8"),
            "receiver": source.replace("\nfrom backend.mcp.native_cua_session import NativeCuaSession\n", "\n")}
        python_prefix = "import sys;sys.path.insert(0," + repr(python_module_root) + ");" if python_module_root is not None else ""
    options = {"python": python, "pythonSource": None, "appAccess": app_access, "approvalHome": approval_home,
        "implementation": implementation, "nativeHelper": native_helper, "enabledSurfaces": list(enabled_surfaces)}
    sources = {"api": (ROOT / "native_cua_api.mjs").read_text(encoding="utf-8"),
        "bridge": (ROOT / "native_cua_bridge.mjs").read_text(encoding="utf-8"), "node": _SERVER,
        "pythonBundle": python_bundle, "pythonPrefix": python_prefix}
    # Compress actual source together once. Nesting base64 module URLs or
    # pre-compressed Python bundles before compression inflates the captured
    # Windows execution wrapper past CreateProcess's 32 KiB argv limit.
    module = ("const sources=" + json.dumps(sources, separators=(",", ":")) + ";\n"
        "const asModule=s=>'data:text/javascript;base64,'+Buffer.from(s).toString('base64');\n"
        "const options=" + json.dumps(options, separators=(",", ":")) + ";\n"
        "if(sources.pythonBundle){const {gzipSync}=await import('node:zlib');"
        "const c=gzipSync(JSON.stringify(sources.pythonBundle)).toString('base64');"
        "options.pythonSource=sources.pythonPrefix+\"import base64,gzip,json;native_bundle=json.loads(gzip.decompress(base64.b64decode('\"+c+\"')));exec(native_bundle['session']);exec(native_bundle['receiver'])\";}\n"
        "options.apiModule=asModule(sources.api);\n"
        "const {createNativeCuaExtension}=await import(asModule(sources.bridge));\n"
        "globalThis.__minicodeNodeReplExtension=({send})=>createNativeCuaExtension({...options,send});\n"
        "await import(asModule(sources.node));")
    payload = base64.b64encode(gzip.compress(module.encode(), mtime=0)).decode()
    return ("await import('data:text/javascript;base64,' + "
        "(await import('node:zlib')).gunzipSync(Buffer.from('" + payload
        + "', 'base64')).toString('base64'))")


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
    bootstrap = build_native_bootstrap(python=python, app_access=app_access,
        approval_home=approval_home, python_module_root=python_module_root,
        implementation=implementation, native_helper=native_helper, enabled_surfaces=enabled_surfaces,
        local_entry=not attachment.is_remote)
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
