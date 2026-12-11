import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { desktop, isDesktop } from "../desktop/runtime";
import { useI18n } from "../i18n";
import { pushToast } from "./ToastContainer";

const WindowCapabilities = createContext<boolean | null>(null);
export const useAppearanceTranslucency = () => useContext(WindowCapabilities) ?? false;

/** The settings catalog and rendered control share the existing native capability owner.
 * Native LEaj.L2 gates appearance-translucent-sidebar on LEaj.Zm.
 * See NOTICE.source-settings-search. */
export function AppearanceWindowCapabilitiesProvider({ children, active = true }: { children: ReactNode; active?: boolean }) {
  const { t } = useI18n();
  const inherited = useContext(WindowCapabilities);
  const [supportsTranslucency, setSupportsTranslucency] = useState(false);
  useEffect(() => {
    if (inherited !== null || !active || !isDesktop()) return;
    let current = true;
    void desktop()!.windowControls.getAppearance().then(state => { if (current) setSupportsTranslucency(state.supportsTranslucency); })
      .catch(error => { if (current) pushToast(t("窗口外观读取失败：{v0}", { v0: String(error) }), "error"); });
    const unsubscribe = desktop()!.windowControls.onAppearanceChanged(state => setSupportsTranslucency(state.supportsTranslucency));
    return () => { current = false; unsubscribe(); };
  }, [active, inherited, t]);
  return <WindowCapabilities.Provider value={inherited ?? supportsTranslucency}>{children}</WindowCapabilities.Provider>;
}
