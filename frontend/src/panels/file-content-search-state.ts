import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { FileContentSearchErrorCode, FileContentSearchMatch } from "../protocol/file-content-search";

export interface FileContentSearchHistoryGroup {
  key: string;
  fileMask: string;
  queries: string[];
  masks: string[];
}
interface FileContentSearchHistory {
  groups: FileContentSearchHistoryGroup[];
  remember: (key: string, query: string | undefined, fileMask: string, rememberMask: boolean) => void;
}

export function fileContentSearchHistoryKey(hostId: string, projectRoots: string[]): string {
  return JSON.stringify([hostId, projectRoots]);
}

export const useFileContentSearchHistory = create<FileContentSearchHistory>()(persist((set) => ({
  groups: [],
  remember: (key, query, fileMask, rememberMask) => set(state => {
    const previous = state.groups.find(group => group.key === key);
    const mask = fileMask.trim();
    return { groups: [{ key, fileMask,
      queries: [...new Set([...(query?.trim() ? [query] : []), ...(previous?.queries ?? [])])].slice(0, 30),
      masks: [...new Set([...(rememberMask && mask ? [mask] : []), ...(previous?.masks ?? [])])].slice(0, 20),
    }, ...state.groups.filter(group => group.key !== key)].slice(0, 20) };
  }),
}), { name: "files-content-search-history", partialize: state => ({ groups: state.groups }) }));

export interface FileContentSearchResult {
  matches: FileContentSearchMatch[];
  loading: boolean;
  limited: boolean;
  error: FileContentSearchErrorCode | null;
}
export interface FileContentSearchDisplay {
  key: string;
  query: string;
  requestKey: string;
  result: FileContentSearchResult;
  refreshing: boolean;
}

/** IlJq keeps finished rows during a refresh only inside the same host/root scope. */
export function fileContentSearchDisplay(previous: FileContentSearchDisplay | null,
  next: Omit<FileContentSearchDisplay, "refreshing">): FileContentSearchDisplay {
  const refreshing = next.result.loading && previous?.key === next.key
    && (previous.result.matches.length > 0 || Boolean(previous.query.trim()) && !previous.result.loading)
    && (previous.refreshing || previous.requestKey !== next.requestKey);
  return { ...next, result: refreshing ? previous.result : next.result, refreshing };
}
