import { useEffect, useMemo, useReducer, useState } from "react";
import { isBrowserProfileImportAllowed } from "../lib/browser-profile-import";

// 49173 o2Kf.p/k share the local import requirement across the page and search.
// The dialog still rechecks the policy before it lists profiles or imports.
export function useBrowserProfileImportPolicy(enabled: boolean) {
  const [allowed, setAllowed] = useState(false);
  const [revision, recheck] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    if (!enabled) {
      setAllowed(false);
      return;
    }
    let current = true;
    void isBrowserProfileImportAllowed().then(value => {
      if (current) setAllowed(value);
    });
    return () => { current = false; };
  }, [enabled, revision]);
  return useMemo(() => ({ allowed: enabled && allowed, recheck }), [enabled, allowed]);
}
