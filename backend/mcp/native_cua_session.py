"""Original-turn app authorization and target lifetime shared by native receivers."""
from __future__ import annotations


class NativeCuaSession:
    def __init__(self, desktop, approval_store=None):
        self.desktop, self.targets, self.approval_store = desktop, {}, approval_store

    def _resolve_window_id(self, args):
        if args.get("window_id") is not None:
            return int(args["window_id"])
        if args.get("windowId") is not None:
            return int(args["windowId"])
        app_query = args.get("app")
        if not isinstance(app_query, str) or not app_query.strip():
            raise KeyError("window_id")
        needle = app_query.strip()
        needle_lower = needle.lower()
        needle_stem = needle_lower[:-4] if needle_lower.endswith(".app") else needle_lower
        exact_match = None
        fallback_match = None
        for win in self.desktop.windows():
            wid_raw = win.get("window_id")
            if wid_raw is None:
                continue
            wid = int(wid_raw)
            candidates = [win.get("bundle_id"), win.get("app_id"), win.get("app"),
                win.get("name"), win.get("executable"), win.get("app_path")]
            if not any(isinstance(c, str) and c.strip().lower() == needle_lower for c in candidates):
                try:
                    ident = self.desktop.identity(wid)
                    candidates.extend([ident.get("bundle_id"), ident.get("app_id"),
                        ident.get("name"), ident.get("executable")])
                except Exception:
                    pass
            for raw in candidates:
                if not isinstance(raw, str) or not raw.strip():
                    continue
                val = raw.strip()
                val_lower = val.lower()
                if val_lower == needle_lower or (
                    needle_lower.endswith(".app") and val_lower.startswith(needle_lower + "/")
                ):
                    exact_match = wid
                    break
                base = val.rsplit("/", 1)[-1].lower()
                base_stem = base[:-4] if base.endswith(".app") else base
                if base == needle_lower or base_stem == needle_stem:
                    fallback_match = fallback_match or wid
            if exact_match is not None:
                break
        resolved = exact_match if exact_match is not None else fallback_match
        if resolved is None:
            raise LookupError(f"No running window found for app {needle!r}")
        return resolved

    def dispatch(self, method, args, owner):
        key = (owner["session_id"], owner["turn_id"])
        if not all(key):
            raise ValueError("Native CUA requires its original thread and turn")
        if method == "list_windows":
            return self.desktop.windows()
        if method == "lookup_app_approval":
            return self.approval_store.get(args["app_id"]) if self.approval_store is not None else None
        if method == "select_window":
            hwnd = self._resolve_window_id(args)
            identity = self.desktop.identity(hwnd)
            token = args["target"]
            self.desktop.pin(hwnd, token)
            summary = self.desktop.summary(hwnd)
            self.targets[token] = {"hwnd": hwnd, "identity": identity, "summary": summary, "owner": key, "approved": False, "approval_scope": ""}
            return {**identity, **summary, "target": token, "window_id": str(hwnd)}
        if method == "end_turn":
            targets = [token for token, value in self.targets.items() if value["owner"] == key]
            for token in targets:
                self.desktop.unpin(self.targets[token]["hwnd"], token)
                del self.targets[token]
            return bool(targets)
        target = self.targets[args["target"]]
        if target["owner"] != key:
            raise PermissionError("The window target belongs to another thread or turn")
        def check_target():
            self.desktop.check_pin(target["hwnd"], args["target"])
            if self.desktop.identity(target["hwnd"]) != target["identity"]:
                raise RuntimeError("The original window or process identity has changed")
            if target["approval_scope"] == "always" and self.approval_store.get(target["identity"]["app_id"]) is None:
                target["approved"] = False
                raise PermissionError("Permanent Computer Use app approval was revoked")
        check_target()
        if method == "grant_app_approval":
            if self.approval_store is None:
                raise RuntimeError("This receiving provider has no persistent app approval store")
            return self.approval_store.grant({**target["identity"], "icon_data_url": target["summary"].get("icon_data_url")})
        if method == "authorize":
            scope = args.get("scope", "session")
            if scope == "always" and (self.approval_store is None or self.approval_store.get(target["identity"]["app_id"]) is None):
                raise PermissionError("The selected app has no persistent approval")
            target["approval_scope"] = scope
            self.desktop.authorize(target["hwnd"], args["target"])
            check_target()
            target["approved"] = True
            return None
        if not target["approved"]:
            raise PermissionError("The selected app has not been approved")
        if method == "get_state":
            state = self.desktop.state(target["hwnd"], args["target"])
            check_target()
            return state
        if method == "screenshot":
            image = self.desktop.capture_target(target["hwnd"], args["target"])
            check_target()
            return image
        self.desktop.input(target["hwnd"], method, args, check_target)
        return None

    def close(self):
        for token, value in self.targets.items():
            self.desktop.unpin(value["hwnd"], token)
        self.targets.clear()


