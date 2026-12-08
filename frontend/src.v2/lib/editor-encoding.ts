import nativeCatalog from "../../../desktop/editor-encodings.json";
import type { EditorTab } from "../stores/types";

export type EditorEncodingId = keyof typeof nativeCatalog;
export type EditorEncodingAction = "reopen" | "save";
type EncodingInfo = { labelLong: string; labelShort: string; order: number; alias?: string; encodeOnly?: boolean };
export const editorEncodings: Record<EditorEncodingId, EncodingInfo> = nativeCatalog;

export function editorTabHasChanges(tab: Pick<EditorTab, "content" | "original" | "encodingDirty" | "nativeDirty">): boolean {
  return tab.nativeDirty ?? (tab.content !== tab.original || Boolean(tab.encodingDirty));
}

export function editorEncodingId(value?: string): EditorEncodingId | undefined {
  const id = value?.toLowerCase().replace(/[^a-z0-9]/g, "");
  return id && Object.hasOwn(editorEncodings, id) ? id as EditorEncodingId : undefined;
}

export function editorEncodingLabel(value?: string): string {
  return editorEncodings[editorEncodingId(value) ?? "utf8"].labelShort;
}

export function encodingPickItems(action: EditorEncodingAction, currentEncoding = "utf8", configuredEncoding = "utf8") {
  const ids = (Object.keys(editorEncodings) as EditorEncodingId[])
    .sort((a, b) => a === configuredEncoding ? -1 : b === configuredEncoding ? 1 : editorEncodings[a].order - editorEncodings[b].order)
    .filter(id => action !== "reopen" || !editorEncodings[id].encodeOnly);
  const exact = ids.findIndex(id => id === currentEncoding);
  const alias = ids.findIndex(id => editorEncodings[id].alias === currentEncoding);
  return { items: ids.map(id => ({ id, label: editorEncodings[id].labelLong, description: id })),
    activeIndex: exact >= 0 ? exact : alias >= 0 ? alias : 0 };
}
