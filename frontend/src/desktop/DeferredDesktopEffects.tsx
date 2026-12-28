import { useDesktopBehaviorPreferences } from "../hooks/useDesktopBehaviorPreferences";
import { useDesktopPets } from "../hooks/useDesktopPets";
import { useNativeDictation } from "../hooks/useNativeDictation";
import { useWorkspaceGit } from "../hooks/useWorkspaceGit";
import { useEffect } from "react";
import { startBrowserTabLifecycleBridge } from "../stores/browser-workbench";
import { startTaskPresenceMirror } from "./task-presence";
import { startThreadCatalogSync } from "./thread-catalog-sync";

/** Keep non-critical desktop observers out of the initial workbench module. */
export function DeferredDesktopEffects() {
  useEffect(startTaskPresenceMirror, []);
  useEffect(() => startThreadCatalogSync(), []);
  useEffect(() => startBrowserTabLifecycleBridge(), []);
  useDesktopBehaviorPreferences();
  useDesktopPets();
  useNativeDictation();
  useWorkspaceGit();
  return null;
}
