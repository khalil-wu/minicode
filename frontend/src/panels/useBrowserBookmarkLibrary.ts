import { useEffect, useState } from "react";
import {
  browserBookmarkLibraryGet, onDesktopBrowserBookmarkLibraryChanged, type BrowserBookmarkLibrary,
} from "../desktop/runtime";

// Both browser chrome and settings read the tree owned by the desktop process.
// A change notification supersedes an older, still pending initial read.
export function useBrowserBookmarkLibrary(active: boolean) {
  const [library, setLibrary] = useState<BrowserBookmarkLibrary | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let revision = 0;
    const accept = (next: BrowserBookmarkLibrary | null) => { if (alive) { setLibrary(next); setStatus(next ? "ready" : "unavailable"); } };
    const off = onDesktopBrowserBookmarkLibraryChanged(next => { revision++; accept(next); });
    const requested = revision;
    void browserBookmarkLibraryGet().then(next => { if (revision === requested) accept(next); }).catch(() => { if (revision === requested) accept(null); });
    return () => { alive = false; off(); };
  }, [active]);
  return { library, status };
}
