import { useCallback, useEffect, useRef, useState } from "react";
import {
  browserBookmarkLibraryGet, onDesktopBrowserBookmarkLibraryChanged, type BrowserBookmarkLibrary,
} from "../desktop/runtime";

// Both browser chrome and settings read the tree owned by the desktop process.
// A change notification supersedes an older, still pending initial read.
export function useBrowserBookmarkLibrary(active: boolean) {
  const [library, setLibrary] = useState<BrowserBookmarkLibrary | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  const read = useRef<(() => Promise<boolean>) | null>(null);
  const refresh = useCallback(() => read.current?.() ?? Promise.resolve(false), []);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    let revision = 0;
    let ready = false;
    let pending: Promise<boolean> | null = null;
    const accept = (next: BrowserBookmarkLibrary | null) => {
      pending = null;
      ready = next !== null;
      setLibrary(next);
      setStatus(ready ? "ready" : "unavailable");
    };
    const off = onDesktopBrowserBookmarkLibraryChanged(next => {
      if (!alive) return;
      revision++;
      accept(next);
    });
    // 49173 LIbf.r → IHwM.J refreshes the projection without mutating the tree.
    // The desktop bridge already subscribes above. Coalesce reads until a
    // newer event supersedes them, including an unavailable notification.
    read.current = () => {
      if (pending) return pending;
      const requested = revision;
      const finish = (next: BrowserBookmarkLibrary | null) => {
        if (!alive) return false;
        if (revision === requested) accept(next);
        return ready;
      };
      pending = browserBookmarkLibraryGet().then(finish, () => finish(null));
      return pending;
    };
    if (!revision) void read.current();
    return () => { alive = false; read.current = null; off(); };
  }, [active]);
  return { library, status, refresh };
}
